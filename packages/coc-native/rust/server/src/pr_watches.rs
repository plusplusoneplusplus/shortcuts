//! The pull request watches (CI auto-fix). Only this process has them: a Node
//! server alone refuses a new one and lets the stored ones wait.
//!
//! Both processes write the rows (`store::trigger`): each adds, pauses, resumes
//! and deletes them for the requests it answers, and Node then says which one
//! changed (`pr_watches/changed`). A watch that is due reads its row again
//! before it does anything, and once more after each answer it waited for.
//!
//! This process keeps the clocks and decides what a look at the pull request
//! leads to (`triggers::lifecycle`). It reads the pull request itself
//! ([`crate::watch_checks`]) and sends the chat the fix and the notes with
//! [`ChatDelivery`]. Node adds a note to a turn that it runs (`pr-watch-steer`)
//! and wakes the chat once the pull request is settled (`pr-watch-settled`). It
//! tells the open pages (the `pr-watch-changed` event) and says when a fix
//! ended (`pr_watches/done`). It also says when a chat's turn ended
//! (`pr_watches/turn_ended`): the pull requests the chat opened are then bound
//! to it, and those of a project's thread are watched, each once. The three
//! operations that can find the watch changed or the fix failed answer
//! `{"error"}` when they did.
//!
//! A watch goes to Node as JSON text: its keys stay in the order they are
//! stored in.
//!
//! The clocks start once Node is healthy ([`PrWatches::start`]) and stop when
//! it closes (`pr_watches/stop`). A fix that a restart kept from its chat goes
//! out right then, not when the pull request is looked at next.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use coc_base::store_owner::StoreId;
use coc_native_core::forge_queue::{to_queue_process_id, to_task_id};
use coc_native_core::linked_prs::plans::Plans;
use coc_native_core::processes::relay_sender::is_orchestrator;
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::sqlite::{Database, Error, Value as SqlValue};
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::store::queue::get_queue_task_row;
use coc_native_core::store::relay::has_delivery_turn;
use coc_native_core::store::trigger::{self, TriggerRecord};
use coc_native_core::triggers::create::{
    build_trigger, plan_monitor_reuse, validate_create_trigger_body,
};
use coc_native_core::triggers::lifecycle::{
    self, ClaimExpectation, DeliveryStart, EvaluatedGate, Patch, StaleCheck, TickGate, TickRoute,
    Trigger,
};
use futures_util::future::BoxFuture;
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, Joining, Message};
use crate::clocks::Clocks;
use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::services::opened_pull_requests::{self, Opened};
use crate::services::pull_request_cache::now_ms;
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_results::THREADS;
use crate::watch_checks::{NotRead, WatchChecks};

/// How long to wait before a due watch that could not be read, written or
/// passed to Node tries again.
const TRY_AGAIN_MS: f64 = 60_000.0;

/// Why a fix is not sent, as Node's action executor says it.
const MOVED: &str = "PR repair owner workspace is missing or changed";

const SANDBOX_PREFIX: &str = "sandbox-";

/// Why a watch ended and what its status says when its sandbox is gone.
const SANDBOX_DELETED: &str = "Its sandbox was deleted";

/// What the status of a watch starts with when its pull request could not be
/// read; the reason follows.
const NOT_READ: &str = "Could not read the pull request: ";

/// The longest a watch waits between two looks after failed ones.
const MAX_BACKOFF_MS: f64 = 3_600_000.0;

/// The most of a reason the status of a watch holds.
const MAX_REASON_CHARS: usize = 300;

#[derive(Clone)]
pub struct PrWatches(Arc<Shared>);

/// Judges the pull request of a watch, `true` for a look asked for by hand, at
/// a time in milliseconds: [`WatchChecks::evaluate`].
pub type Judge =
    Arc<dyn Fn(Js, bool, f64) -> BoxFuture<'static, Result<Js, NotRead>> + Send + Sync>;

struct Shared {
    chats: ChatDatabase,
    /// `None` while Node sends the chats their messages.
    delivery: ChatDelivery,
    /// What time it is, in milliseconds.
    now: fn() -> f64,
    /// Set once Node is healthy; no clock runs before.
    node: OnceLock<Upstream>,
    /// Whether the watches are on: `None` until they started.
    known: tokio::sync::watch::Sender<Option<bool>>,
    judge: OnceLock<Judge>,
    clocks: Clocks<String>,
    /// The watches being looked at.
    ticking: Mutex<HashSet<String>>,
}

/// A stored watch: a trigger as coc's `trigger-store.ts` reads it.
#[derive(Clone)]
struct Watch(Js);

/// What the look at a pull request led to, once the rows are written.
#[derive(Default)]
struct Next {
    /// What to tell the pages, in order.
    tell: Vec<&'static str>,
    /// Why a fix asked for by hand is not sent.
    refused: Option<String>,
    then: Then,
}

#[derive(Default)]
enum Then {
    #[default]
    Nothing,
    /// Send the fix the watch holds.
    Deliver(Delivery),
    /// Tell the chat something, once.
    Note(Watch, KeyedText),
    /// The pull request merged or closed; these other watches look again soon.
    Settled(Watch, Js, Vec<String>),
}

struct Delivery {
    watch: Watch,
    /// The fix's receipt, and how often it was sent with this one.
    id: String,
    attempts: f64,
}

/// A one-time text for the chat.
#[derive(Clone)]
struct KeyedText {
    key: String,
    text: String,
}

/// Why a watch was not created.
#[derive(Debug)]
pub enum NotCreated {
    Invalid(String),
    /// The chat does not own the pull request, or a fix is in the way.
    Conflict(String),
    Failed(String),
}

impl NotCreated {
    pub(crate) fn text(self) -> String {
        match self {
            Self::Invalid(why) | Self::Conflict(why) | Self::Failed(why) => why,
        }
    }
}

/// A watch, and what to tell the pages when a row was written.
type Made = (Watch, Option<&'static str>);

enum CreateError {
    Refused(NotCreated),
    Database(Error),
}

impl From<NotCreated> for CreateError {
    fn from(why: NotCreated) -> Self {
        Self::Refused(why)
    }
}

impl From<Error> for CreateError {
    fn from(error: Error) -> Self {
        Self::Database(error)
    }
}

impl PrWatches {
    pub fn new(chats: ChatDatabase, delivery: ChatDelivery) -> Self {
        Self::with_clock(chats, delivery, now_ms)
    }

    pub fn with_clock(chats: ChatDatabase, delivery: ChatDelivery, now: fn() -> f64) -> Self {
        let (node, judge) = (OnceLock::new(), OnceLock::new());
        let clocks = Clocks::new(now);
        Self(Arc::new(Shared {
            chats,
            delivery,
            now,
            node,
            known: tokio::sync::watch::Sender::new(None),
            judge,
            clocks,
            ticking: Mutex::default(),
        }))
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Call {
            id: String,
            #[serde(default)]
            success: bool,
            delivery_id: Option<String>,
            #[serde(default)]
            reason: String,
        }
        let store = StoreId::PrWatches.as_str();
        let watches = self.clone();
        registry.register(store, "changed", move |body| {
            let watches = watches.clone();
            async move {
                watches.changed(argument::<Call>(body)?.id).await;
                Ok(Value::Null)
            }
        });
        let watches = self.clone();
        registry.register(store, "done", move |body| {
            let watches = watches.clone();
            async move {
                let Call { id, success, delivery_id, .. } = argument(body)?;
                let done = watches.patch(id, move |watch| {
                    lifecycle::complete_action(watch, success, delivery_id.as_deref())
                });
                done.await.map(|()| Value::Null).map_err(failed)
            }
        });
        let watches = self.clone();
        registry.register(store, "release", move |body| {
            let watches = watches.clone();
            async move {
                let Call { id, delivery_id, reason, .. } = argument(body)?;
                let delivery_id = delivery_id.unwrap_or_default();
                let released = watches.patch(id, move |watch| {
                    lifecycle::release_stale_repair(watch, &delivery_id, &reason)
                });
                released.await.map(|()| Value::Null).map_err(failed)
            }
        });
        let watches = self.clone();
        registry.register(store, "turn_ended", move |body| {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Ended {
                chat_id: String,
                /// The setting `pullRequests.autoRepairProjectThreads`.
                auto_fix: bool,
            }
            let watches = watches.clone();
            async move {
                let Ended { chat_id, auto_fix } = argument(body)?;
                let ended = watches.turn_ended(chat_id, auto_fix).await;
                ended.map(|()| Value::Null).map_err(failed)
            }
        });
        let watches = self.clone();
        registry.register(store, "end_workspace", move |body| {
            #[derive(Deserialize)]
            struct Deleted {
                workspace: String,
            }
            let watches = watches.clone();
            async move {
                let ended = watches.end_workspace(argument::<Deleted>(body)?.workspace).await;
                ended.map(|()| Value::Null).map_err(failed)
            }
        });
        let watches = self.clone();
        registry.register(store, "stop", move |_| {
            watches.0.clocks.stop();
            async { Ok(Value::Null) }
        });
    }

    /// Start a clock for every watch that polls. What came due while the server
    /// was down is looked at now.
    pub async fn start(self, node: Upstream) {
        let checks = Arc::new(WatchChecks::new(node.clone()));
        let judge = move |watch: Js, manual, now| {
            let checks = Arc::clone(&checks);
            Box::pin(async move { checks.evaluate(&watch, manual, now).await }) as BoxFuture<_>
        };
        self.start_with(node, Arc::new(judge)).await;
    }

    /// [`Self::start`] with another judge (tests).
    pub async fn start_with(self, node: Upstream, judge: Judge) {
        // Before the rows are read: a change from now on sets its own clock.
        let _ = self.0.judge.set(judge);
        let _ = self.0.node.set(node);
        self.0.known.send_replace(Some(true));
        let now = (self.0.now)();
        let delivery = self.0.delivery.clone();
        let read = self.0.chats.transaction(move |database| {
            trigger::ensure_table(database)?;
            let rows = trigger::get_all(database)?;
            let resumed = |row: &TriggerRecord| {
                let mut watch = Watch::of(row)?;
                if let Some(patch) = cut_off(database, &delivery, &watch)? {
                    watch.apply(patch);
                    watch.save(database)?;
                }
                if let Some(patch) = lifecycle::resume_delivery(&watch.view()?, now) {
                    watch.apply(patch);
                    watch.set(&["nextTickAt"], Js::str(iso(now)?));
                    watch.save(database)?;
                }
                Ok((watch, row.id.clone()))
            };
            rows.iter().map(resumed).collect()
        });
        let watches: Vec<(Watch, String)> = match read.await {
            Ok(watches) => watches,
            Err(error) => {
                crate::startup_retry::say(format_args!(
                    "[coc-server] pull request watches are off: {error}"
                ));
                return;
            }
        };
        let armed = watches.into_iter().filter(|(watch, id)| self.arm(id, watch.view(), false));
        crate::startup_retry::say(format_args!(
            "[coc-server] pull request watches: {} polling",
            armed.count()
        ));
    }

    /// Go by a watch's row as it is now.
    async fn changed(&self, id: String) {
        self.0.clocks.clear(&id);
        // `start` reads every row.
        if self.0.node.get().is_some() {
            self.arm_by_row(id, false).await;
        }
    }

    /// End the active and paused watches of the workspace of a deleted
    /// sandbox: nothing is left for them to fix.
    pub async fn end_workspace(&self, workspace: String) -> Result<(), String> {
        let ended = self.0.chats.transaction(move |database| {
            let mut ended = Vec::new();
            for row in trigger::get_by_workspace(database, &workspace)? {
                let Some(mut watch) = Watch::read(database, &row.id)? else { continue };
                let view = watch.view()?;
                let live = view.status == "active" || view.status == "paused";
                if !live || view.binding.is_some() {
                    continue;
                }
                let (patch, event) = lifecycle::terminate(&view, "disarmed", SANDBOX_DELETED, None);
                watch.apply(patch);
                watch.set(&["event", "repairStatus"], Js::str(SANDBOX_DELETED));
                watch.save(database)?;
                ended.push((row.id, event));
            }
            Ok(ended)
        });
        for (id, event) in ended.await? {
            self.changed(id.clone()).await;
            self.tell(event, &id).await;
        }
        Ok(())
    }

    /// Change a watch from outside a look at its pull request.
    async fn patch(
        &self,
        id: String,
        change: impl FnOnce(&Trigger) -> Option<Patch> + Send + 'static,
    ) -> Result<(), String> {
        let watch_id = id.clone();
        let changed = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(false) };
            let Some(patch) = change(&watch.view()?) else { return Ok(false) };
            watch.apply(patch);
            watch.save(database)?;
            Ok(true)
        });
        if changed.await? {
            self.tell("trigger-updated", &id).await;
        }
        Ok(())
    }

    /// What Node's `done` does: a fix the watch sent ended
    /// ([`crate::turn_after`] says so for a turn that ran here).
    pub(crate) async fn action_done(
        &self,
        id: String,
        success: bool,
        delivery_id: Option<String>,
    ) -> Result<(), String> {
        self.patch(id, move |watch| {
            lifecycle::complete_action(watch, success, delivery_id.as_deref())
        })
        .await
    }

    /// Why the fix `delivery_id` of watch `id`, which waits in its chat, is out
    /// of date, if it is (coc's `findStaleRepairReason`). The pull request is
    /// read with `checks`; when it can't be, the fix stays.
    pub(crate) async fn stale_repair(
        &self,
        checks: &WatchChecks,
        id: &str,
        delivery_id: &str,
    ) -> Result<Option<String>, String> {
        let watch_id = id.to_owned();
        let read = self.0.chats.transaction(move |database| {
            let Some(watch) = Watch::read(database, &watch_id)? else { return Ok(None) };
            Ok(Some((watch.view()?, watch.0)))
        });
        let Some((view, watch)) = read.await? else {
            return Ok(None);
        };
        let mut check = lifecycle::stale_repair_check(Some(&view), delivery_id, true, None);
        if check == StaleCheck::ReadPr {
            let head = match checks.pr_head(&watch).await {
                Ok(head) => head,
                Err(error) => {
                    eprintln!(
                        "[coc-server] could not read the pull request of watch {id} again; the fix request goes on: {error}"
                    );
                    return Ok(None);
                }
            };
            check = lifecycle::stale_repair_check(Some(&view), delivery_id, true, Some(&head));
        }
        Ok(match check {
            StaleCheck::Stale(reason) => Some(reason),
            StaleCheck::Current | StaleCheck::ReadPr => None,
        })
    }

    /// What Node's `release` does: drop a fix that was out of date before it ran.
    pub(crate) async fn release_stale(
        &self,
        id: String,
        delivery_id: String,
        reason: String,
    ) -> Result<(), String> {
        self.patch(id, move |watch| lifecycle::release_stale_repair(watch, &delivery_id, &reason))
            .await
    }

    // ------------------------------------------------------------------
    // What a person changes
    // ------------------------------------------------------------------

    /// The server that the started clocks ask.
    pub(crate) fn node(&self) -> Option<&Upstream> {
        self.0.node.get()
    }

    /// Whether the clocks are started.
    pub fn on(&self) -> bool {
        self.0.node.get().is_some()
    }

    /// Whether the watches are on, once they started; waits up to `limit` for
    /// that after a start. `None`: not within it.
    pub async fn known_on(&self, limit: std::time::Duration) -> Option<bool> {
        let mut known = self.0.known.subscribe();
        let said = known.wait_for(Option::is_some);
        let said = tokio::time::timeout(limit, async { said.await.map(|on| *on) }).await;
        said.ok()?.ok().flatten()
    }

    /// Watch a pull request for the chat that owns it. The chat's watch on it is
    /// used again when it has one: resumed, and widened to conflicts if asked.
    /// Without `watch` it does not poll, and only holds a fix asked for by hand.
    pub async fn create(
        &self,
        workspace: String,
        request: Value,
        watch: bool,
    ) -> Result<Js, NotCreated> {
        let now = (self.0.now)();
        let made =
            self.add(move |database| create(database, &workspace, &request, watch, now).map(Some));
        Ok(made.await?.expect("a watch or why not"))
    }

    /// `write` a watch in one transaction, then set its clock and tell the pages.
    async fn add(
        &self,
        write: impl FnOnce(&Database) -> Result<Option<Made>, CreateError> + Send + 'static,
    ) -> Result<Option<Js>, NotCreated> {
        let made = self.0.chats.transaction(move |database| match write(database) {
            Ok(made) => Ok(Ok(made)),
            Err(CreateError::Refused(why)) => Ok(Err(why)),
            Err(CreateError::Database(error)) => Err(error),
        });
        let Some((watch, event)) = made.await.map_err(NotCreated::Failed)?? else {
            return Ok(None);
        };
        if let Some(event) = event {
            let id = watch.0.prop("id").js_string();
            self.changed(id.clone()).await;
            self.tell(event, &id).await;
        }
        Ok(Some(watch.0))
    }

    /// Watch the pull request a project thread opened, conflicts included, unless
    /// that was done before: a watch that was turned off since stays off. A plan
    /// of linked pull requests asks its threads for these fixes itself.
    pub async fn create_once(
        &self,
        workspace: String,
        chat: String,
        origin: String,
        pr: String,
    ) -> Result<Option<Js>, NotCreated> {
        let event = json!({
            "type": "condition-monitor", "monitor": "ci-failure",
            "originId": origin, "prId": pr, "repairScope": "ci-and-conflicts",
        });
        let request = json!({ "processId": chat, "event": event });
        let task = to_task_id(&chat).unwrap_or(chat);
        let now = (self.0.now)();
        // The watch and the note that it was made are one write: a restart in
        // between would turn a watch on again that a person turned off.
        let made = self.add(move |database| {
            if in_linked_plan(database, &workspace)? {
                return Ok(None);
            }
            trigger::ensure_auto_repair_table(database)?;
            if trigger::auto_repair_armed(database, &origin, &pr, &task)? {
                return Ok(None);
            }
            let made = create(database, &workspace, &request, true, now)?;
            trigger::record_auto_repair(database, &origin, &pr, &task, &iso(now)?)?;
            Ok(Some(made))
        });
        made.await
    }

    /// Bind the pull requests a chat opened to it, once its turn has ended, and
    /// with `fix` watch those of a project's thread, unless it is the chat that
    /// leads the project. Every turn's end looks at the whole chat, so what a
    /// restart cut off is made up for by the next.
    pub(crate) async fn turn_ended(&self, chat: String, fix: bool) -> Result<(), String> {
        let id = chat.clone();
        let facts = self.0.chats.transaction(move |database| {
            let head = get_process_head_json(database, &id, true)?;
            let leads =
                head.as_deref().and_then(Js::parse).is_some_and(|chat| is_orchestrator(&chat));
            Ok((workspace_of_chat(database, &id)?, leads))
        });
        let (Some(workspace), leads) = facts.await? else { return Ok(()) };
        let opened =
            opened_pull_requests::bind(&self.0.chats, workspace.clone(), chat.clone()).await?;
        let of_project = is_group_id(&workspace) || workspace.starts_with(SANDBOX_PREFIX);
        if opened.is_empty() || !fix || !of_project || leads {
            return Ok(());
        }
        let mut failed = Ok(());
        for Opened { origin, number } in opened {
            let made = self.create_once(workspace.clone(), chat.clone(), origin, number.clone());
            // One that can't be watched must not hold up the others.
            if let Err(why) = made.await {
                failed = Err(format!("pull request {number} is not watched: {}", why.text()));
            }
        }
        failed
    }

    /// Send the chat one fix for the pull request's failed checks now, without
    /// keeping a watch.
    pub async fn repair_once(&self, workspace: String, request: Value) -> Result<Js, NotCreated> {
        let watch = self.create(workspace, request, false).await?;
        let id = watch.prop("id").js_string();
        self.tick(id.clone(), true).await.map_err(NotCreated::Conflict)?;
        let read = self.0.chats.transaction(move |database| Watch::read(database, &id));
        Ok(read.await.map_err(NotCreated::Failed)?.map_or(watch, |now| now.0))
    }

    /// Set a watch to `active` or `paused`; answers it, or why it can't be.
    /// `None`: it is gone.
    pub async fn set_status(
        &self,
        id: String,
        target: &'static str,
    ) -> Result<Option<Result<Js, String>>, String> {
        let (watch_id, now) = (id.clone(), (self.0.now)());
        let changed = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(None) };
            let change = lifecycle::set_status(&watch.view()?, target, now);
            let change = change.map_err(Error::InvalidArgument)?;
            watch.apply(change.patch);
            watch.save(database)?;
            Ok(Some((change.emit, change.error.map_or(Ok(watch.0), |why| Err(why.to_owned())))))
        });
        let Some((event, changed)) = changed.await? else { return Ok(None) };
        self.changed(id.clone()).await;
        self.tell(event, &id).await;
        Ok(Some(changed))
    }

    /// Stop a watch and delete it; one with a fix on its way is kept, stopped,
    /// until that lands.
    pub async fn remove(&self, id: String) -> Result<(), String> {
        let watch_id = id.clone();
        let stopped = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(None) };
            let (patch, keep) = lifecycle::remove(&watch.view()?);
            watch.apply(patch);
            watch.save(database)?;
            Ok(Some(keep))
        });
        let Some(keep) = stopped.await? else { return Ok(()) };
        self.changed(id.clone()).await;
        // Node reads the row to tell the pages, so it goes only then.
        self.tell("trigger-disarmed", &id).await;
        if !keep {
            self.0.chats.transaction(move |database| trigger::delete(database, &id)).await?;
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // Clocks
    // ------------------------------------------------------------------

    async fn arm_by_row(&self, id: String, failed: bool) {
        let watch_id = id.clone();
        let row = self.0.chats.transaction(move |database| {
            Watch::read(database, &watch_id)?.map(|watch| watch.view()).transpose()
        });
        match row.await {
            Ok(Some(watch)) => {
                self.arm(&id, Ok(watch), failed);
            }
            Ok(None) => {}
            Err(error) => {
                eprintln!("[coc-server] pull request watch {id} could not be read: {error}");
                self.set_clock(id, (self.0.now)() + TRY_AGAIN_MS);
            }
        }
    }

    /// Set the clock of a watch that polls, and say whether it does; one whose
    /// last look `failed` is not due again at once.
    fn arm(&self, id: &str, watch: Result<Trigger, Error>, failed: bool) -> bool {
        let Some(watch) = watch.ok().filter(lifecycle::is_watched) else { return false };
        let now = (self.0.now)();
        let next = watch.next_tick_at.as_deref().map(date_parse).filter(|next| !next.is_nan());
        let interval = lifecycle::poll_interval(&watch.event);
        let due = next.or(interval.map(|interval| now + interval)).unwrap_or(now + TRY_AGAIN_MS);
        self.set_clock(id.to_owned(), if failed && due <= now { now + TRY_AGAIN_MS } else { due });
        true
    }

    fn set_clock(&self, id: String, due_ms: f64) {
        self.0.clocks.set(id.clone(), due_ms, self.clone().due(id));
    }

    async fn due(self, id: String) {
        if let Err(error) = self.tick(id.clone(), false).await {
            eprintln!("[coc-server] pull request watch {id}: {error}");
        }
    }

    // ------------------------------------------------------------------
    // A look at the pull request
    // ------------------------------------------------------------------

    /// Look at a watch's pull request and act on it; `manual` when a person
    /// asked for a fix now, who then hears why there is none.
    pub async fn tick(&self, id: String, manual: bool) -> Result<(), String> {
        if !self.ticking().insert(id.clone()) {
            return match manual {
                true => Err("PR evaluation or repair admission is already in flight".to_owned()),
                false => Ok(()),
            };
        }
        let ticked = self.look(&id, manual).await;
        self.ticking().remove(&id);
        self.arm_by_row(id, ticked.is_err()).await;
        ticked
    }

    async fn look(&self, id: &str, manual: bool) -> Result<(), String> {
        let node = self.0.node.get().ok_or("the Node server is not ready")?;
        if self.0.clocks.stopped() {
            return Ok(());
        }
        let Some((watch, before)) = self.begin(id, manual).await? else { return Ok(()) };
        let judged = self.judge(&watch, manual).await?;
        if self.0.clocks.stopped() {
            return Ok(());
        }
        let mut outcome = match judged {
            Ok(outcome) => outcome,
            Err(error) => {
                self.unreadable(id, &error).await?;
                eprintln!("[coc-server] pull request watch {id} could not read its PR: {error}");
                return if manual { Err(error) } else { Ok(()) };
            }
        };
        forget_read_failures(&mut outcome);
        if let Some(heads_up) = self.wanted_heads_up(id, &outcome, &before, manual).await? {
            if self.steer(node, id, &heads_up).await? {
                set(&mut outcome, &["event", "conflictSteerKey"], Js::str(heads_up.key));
            }
        }
        let (now, watch_id) = ((self.0.now)(), id.to_owned());
        let decided = self.0.chats.transaction(move |database| {
            decide(database, &watch_id, outcome, &before, manual, now)
        });
        let next = decided.await?;
        for event in &next.tell {
            self.tell(event, id).await;
        }
        match next.then {
            Then::Nothing => {}
            Then::Deliver(delivery) => {
                let sent = self.deliver(node, id, delivery).await?;
                // A retry's failure is on the watch; by hand, the fix is new.
                if let Err(error) = sent {
                    eprintln!("[coc-server] pull request watch {id} could not send a fix: {error}");
                    if manual {
                        return Err(error);
                    }
                }
            }
            Then::Note(watch, note) => self.notify(node, id, &watch, &note).await?,
            Then::Settled(watch, settled, recheck) => {
                for sibling in recheck {
                    self.arm_by_row(sibling, false).await;
                }
                let body = json!({ "trigger": watch.text(), "settled": settled.to_json() });
                let told = rpc::query_and_wait(node, "pr-watch-settled", &body).await;
                told.map_err(|error| format!("pr-watch-settled: {error}"))?;
            }
        }
        next.refused.map_or(Ok(()), Err)
    }

    /// The `EvaluationOutcome` of a watch's pull request as it is now, or why
    /// it could not be read.
    async fn judge(&self, watch: &Watch, manual: bool) -> Result<Result<Js, String>, String> {
        let judge = self.0.judge.get().ok_or("the Node server is not ready")?;
        match judge(watch.0.clone(), manual, (self.0.now)()).await {
            Ok(outcome) => Ok(Ok(outcome)),
            Err(NotRead::Provider(error)) => Ok(Err(error)),
            Err(NotRead::Failed(error)) => Err(error),
        }
    }

    /// The watch to look at, `None` when there is nothing to do.
    async fn begin(&self, id: &str, manual: bool) -> Result<Option<(Watch, Trigger)>, String> {
        let (now, watch_id) = ((self.0.now)(), id.to_owned());
        let begun = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(None) };
            let view = watch.view()?;
            Ok(match lifecycle::tick_gate(&view, manual, now) {
                TickGate::Skip => None,
                TickGate::Evaluate if sandbox_gone(database, &view.workspace_id)? => {
                    let (patch, event) =
                        lifecycle::terminate(&view, "disarmed", SANDBOX_DELETED, None);
                    watch.apply(patch);
                    watch.set(&["event", "repairStatus"], Js::str(SANDBOX_DELETED));
                    watch.save(database)?;
                    Some(Err((event, true)))
                }
                TickGate::Evaluate => Some(Ok((watch, view))),
                TickGate::Expire => {
                    let (patch, event) =
                        lifecycle::terminate(&view, "expired", "TTL exceeded", None);
                    watch.apply(patch);
                    watch.save(database)?;
                    Some(Err((event, false)))
                }
            })
        });
        match begun.await? {
            Some(Err((event, gone))) => {
                self.tell(event, id).await;
                if gone {
                    eprintln!("[coc-server] pull request watch {id} ended: {SANDBOX_DELETED}");
                    if manual {
                        return Err(SANDBOX_DELETED.to_owned());
                    }
                }
                Ok(None)
            }
            Some(Ok(begun)) => Ok(Some(begun)),
            None => Ok(None),
        }
    }

    /// Record why the pull request could not be read; the next look is later
    /// each time it fails again.
    async fn unreadable(&self, id: &str, reason: &str) -> Result<(), String> {
        let (now, watch_id) = ((self.0.now)(), id.to_owned());
        let status =
            format!("{NOT_READ}{}", reason.chars().take(MAX_REASON_CHARS).collect::<String>());
        let recorded = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(false) };
            let failures = watch.0.prop("event").prop("readFailures");
            let failures = if let Js::Num(count) = failures { count.max(0.0) + 1.0 } else { 1.0 };
            watch.set(&["event", "repairStatus"], Js::str(status));
            watch.set(&["event", "readFailures"], Js::Num(failures));
            watch.poll_later(now, failures)?;
            watch.save(database)?;
            Ok(true)
        });
        if recorded.await? {
            self.tell("trigger-updated", id).await;
        }
        Ok(())
    }

    /// The heads-up for a chat that is mid-turn, when the outcome has one and
    /// still counts.
    async fn wanted_heads_up(
        &self,
        id: &str,
        outcome: &Js,
        before: &Trigger,
        manual: bool,
    ) -> Result<Option<KeyedText>, String> {
        let Some(heads_up) = keyed_text(outcome, "headsUp") else { return Ok(None) };
        if outcome.prop("autoDisarm").truthy() {
            return Ok(None);
        }
        let (watch_id, revision) = (id.to_owned(), before.revision);
        let current = self.0.chats.transaction(move |database| {
            Watch::read(database, &watch_id)?.map(|watch| watch.view()).transpose()
        });
        let gate = lifecycle::evaluated_gate(current.await?.as_ref(), revision, manual);
        Ok((gate == EvaluatedGate::Continue).then_some(heads_up))
    }

    /// Add a conflict heads-up to the chat's running turn, once per key; whether
    /// it landed.
    async fn steer(&self, node: &Upstream, id: &str, note: &KeyedText) -> Result<bool, String> {
        let watch_id = id.to_owned();
        let read = self.0.chats.transaction(move |database| Watch::read(database, &watch_id));
        let Some(watch) = read.await? else { return Ok(false) };
        let (chat, workspace) = (watch.0.prop("processId"), watch.0.prop("workspaceId"));
        let (chat, workspace) = (chat.js_string(), workspace.js_string());
        let receipt = lifecycle::receipt_id("pr-conflict-steer", id, &note.key);
        let taken = if self.0.delivery.runs(&chat) {
            let (workspace, text) = (&workspace, &note.text);
            let joining =
                Joining { chat: &chat, workspace, receipt: &receipt, text, from: Js::Undef };
            // A failure leaves the text for the next look.
            self.0.delivery.join(node, &joining).await.unwrap_or_else(|error| {
                eprintln!("[coc-server] pull request watch {id}: no heads-up: {error}");
                false
            })
        } else {
            node_steers(node, id, &watch, &receipt, &note.text).await
        };
        if !taken {
            return Ok(false);
        }
        self.record_note(id, "conflictSteerKey", note).await?;
        Ok(true)
    }

    /// Post a one-time note in the chat; one that could not be posted comes
    /// again with the next look.
    async fn notify(
        &self,
        node: &Upstream,
        id: &str,
        watch: &Watch,
        note: &KeyedText,
    ) -> Result<(), String> {
        let receipt = lifecycle::receipt_id("pr-repair-notice", id, &note.key);
        let chat = watch.0.prop("processId").js_string();
        let posted = self.0.delivery.post(node, &chat, &receipt, &note.text).await;
        let taken = posted.unwrap_or_else(|error| {
            eprintln!("[coc-server] pull request watch {id}: no note for the chat: {error}");
            false
        });
        if taken && self.record_note(id, "conflictNoticeKey", note).await? {
            self.tell("trigger-updated", id).await;
        }
        Ok(())
    }

    /// Whether the watch is still there to record it on.
    async fn record_note(
        &self,
        id: &str,
        field: &'static str,
        note: &KeyedText,
    ) -> Result<bool, String> {
        let (watch_id, key) = (id.to_owned(), note.key.clone());
        let recorded = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(false) };
            watch.set(&["event", field], Js::str(key));
            watch.save(database)?;
            Ok(true)
        });
        recorded.await
    }

    /// Send the fix a watch holds; the inner error is why the chat can't have it.
    async fn send_fix(
        &self,
        node: &Upstream,
        watch: &Watch,
        receipt: &str,
    ) -> Result<Result<(), String>, String> {
        let view = watch.view().map_err(|error| error.to_string())?;
        let (chat, now) = (view.process_id.clone(), (self.0.now)());
        let checked = self.0.chats.transaction(move |database| {
            if workspace_of_chat(database, &view.process_id)?.as_deref() != Some(&view.workspace_id)
            {
                return Ok(Err(MOVED.to_owned()));
            }
            check_owner(database, &view.workspace_id, &view, now)
        });
        if let Err(refused) = checked.await? {
            return Ok(Err(refused));
        }
        let fix = watch.0.prop("event").prop("repairDelivery");
        let mut source = Js::obj(vec![
            ("source", Js::str("trigger")),
            ("triggerId", watch.0.prop("id")),
            ("deliveryId", Js::str(receipt)),
        ]);
        if fix.prop("prAutoFix").truthy() {
            source.set("prAutoFix", fix.prop("prAutoFix"));
        }
        let text = fix.prop("prompt").js_string();
        let note = Note { receipt, text: &text, model: None, source, kind: Kind::Fix };
        self.0.delivery.hand_over(node, &Message { chat: &chat, note, name: None }).await
    }

    /// Send the fix a watch holds and record how that went; the inner error is
    /// the chat's. When Node goes away meanwhile, the fix stays pending under the
    /// same receipt, which a chat takes only once.
    async fn deliver(
        &self,
        node: &Upstream,
        id: &str,
        delivery: Delivery,
    ) -> Result<Result<(), String>, String> {
        let Delivery { watch, id: receipt, attempts } = delivery;
        let sent = self.send_fix(node, &watch, &receipt).await?;
        let failed = sent.is_err();
        let (now, watch_id) = ((self.0.now)(), id.to_owned());
        let recorded = self.0.chats.transaction(move |database| {
            let Some(mut watch) = Watch::read(database, &watch_id)? else { return Ok(false) };
            let view = watch.view()?;
            let patch = match failed {
                true => lifecycle::delivery_failed(&view, &receipt, attempts, now),
                false => lifecycle::delivery_admitted(&view, &receipt).map(|(patch, _)| patch),
            };
            let Some(patch) = patch else { return Ok(false) };
            watch.apply(patch);
            watch.save(database)?;
            Ok(true)
        });
        if recorded.await? && failed {
            self.tell("trigger-updated", id).await;
        }
        Ok(sent)
    }

    // ------------------------------------------------------------------

    fn ticking(&self) -> MutexGuard<'_, HashSet<String>> {
        self.0.ticking.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Tell the open pages that a watch changed; `event` is their name for it.
    async fn tell(&self, event: &str, id: &str) {
        // Before `start` no page is open.
        if let Some(node) = self.0.node.get() {
            rpc::send_event(node, "pr-watch-changed", &json!({ "type": event, "id": id })).await;
        }
    }
}

/// What a restart makes of the fix that `watch` sent, unless its chat still
/// works on it: its turn may have ended without the watch hearing so.
fn cut_off(
    database: &Database,
    delivery: &ChatDelivery,
    watch: &Watch,
) -> Result<Option<Patch>, Error> {
    let view = watch.view()?;
    let Some(receipt) = view.delivery().filter(|_| view.in_flight) else { return Ok(None) };
    let chat = watch.0.prop("action").prop("processId").js_string();
    let Some(head) = get_process_head_json(database, &chat, true)? else {
        return Ok(lifecycle::settle_cut_off(&view, None));
    };
    let head = Js::parse(&head).unwrap_or(Js::Undef);
    let waits = matches!(head.prop("pendingMessages"), Js::Arr(waiting) if waiting.iter()
        .any(|message| message.prop("context").prop("deliveryId") == Js::str(&*receipt.id)));
    let status = head.prop("status").js_string();
    let works = ["created", "queued", "running", "cancelling"].contains(&&*status);
    if waits || works || delivery.works_on(&chat) {
        return Ok(None);
    }
    let ran = has_delivery_turn(database, &chat, &receipt.id)?;
    Ok(lifecycle::settle_cut_off(&view, ran.then_some(status == "completed")))
}

/// Store the watch `request` asks for; answers it and what to tell the pages,
/// `None` when the chat's watch already does what was asked.
fn create(
    database: &Database,
    workspace: &str,
    request: &Value,
    watch: bool,
    now: f64,
) -> Result<Made, CreateError> {
    if let Some(why) = validate_create_trigger_body(request) {
        return Err(NotCreated::Invalid(why).into());
    }
    let uuid = lifecycle::random_uuid();
    let built = build_trigger(workspace, request, now, &uuid).map_err(NotCreated::Invalid)?;
    let mut new = Watch(parse(&built)?);
    let candidate = new.view()?;
    let chat = &candidate.process_id;
    match workspace_of_chat(database, chat)? {
        None => {
            let why = "PR repair owner workspace is missing or changed";
            return Err(NotCreated::Conflict(why.to_owned()).into());
        }
        Some(owner) if owner != workspace => {
            let why = "processId belongs to a different workspace";
            return Err(NotCreated::Invalid(why.to_owned()).into());
        }
        Some(_) => {}
    }
    check_owner(database, workspace, &candidate, now)?.map_err(NotCreated::Conflict)?;

    let rows = trigger::get_by_workspace(database, workspace)?;
    let mut watches = rows.iter().map(Watch::of).collect::<Result<Vec<_>, _>>()?;
    let views = watches.iter().map(Watch::view).collect::<Result<Vec<_>, _>>()?;
    if let Some(reuse) = plan_monitor_reuse(&candidate, &views, now, watch) {
        if let Some(why) = reuse.error {
            return Err(NotCreated::Conflict(why.to_owned()).into());
        }
        let mut found = watches.swap_remove(reuse.index);
        let Some(patch) = reuse.update else { return Ok((found, None)) };
        found.apply(patch);
        found.save(database)?;
        return Ok((found, Some("trigger-updated")));
    }
    if !watch {
        new.set(&["status"], Js::str("paused"));
        new.set(&["nextTickAt"], Js::Null);
    }
    trigger::insert(database, &new.row())?;
    Ok((new, Some("trigger-created")))
}

/// The workspace of a chat, by its id or the one it has in the queue, where a
/// chat that has not started yet only is.
pub(crate) fn workspace_of_chat(database: &Database, chat: &str) -> Result<Option<String>, Error> {
    let other = to_task_id(chat).unwrap_or_else(|| to_queue_process_id(chat));
    for id in [chat, &other] {
        if let Some(head) = get_process_head_json(database, id, true)? {
            let head = Js::parse(&head).unwrap_or(Js::Undef);
            return Ok(match head.prop("metadata").prop("workspaceId") {
                Js::Str(workspace) if !workspace.is_empty() => Some(workspace),
                _ => None,
            });
        }
    }
    let task = to_task_id(chat).unwrap_or_else(|| chat.to_owned());
    Ok(get_queue_task_row(database, &task)?.and_then(|row| match row.get("repo_id") {
        Some(SqlValue::Text(repo)) if !repo.is_empty() => Some(repo.clone()),
        _ => None,
    }))
}

/// Only the chat bound to a pull request may be sent fixes for it. One of a
/// sandbox that nobody owns yet, opened with the sandbox's Create PRs, goes to
/// the first chat of that sandbox that watches it. The inner error is why not.
fn check_owner(
    database: &Database,
    workspace: &str,
    candidate: &Trigger,
    now: f64,
) -> Result<Result<(), String>, Error> {
    let event = &candidate.event;
    let origin = event.origin_id.as_deref().unwrap_or_default();
    let pr = event.pr_id.as_deref().unwrap_or_default();
    let chat = &candidate.process_id;
    let task = to_task_id(chat).unwrap_or_else(|| chat.clone());
    let bindings = ChatBindings::new(database.clone(), BoundTo::PullRequest);
    match bindings.get(origin, pr)? {
        Some(binding) if binding.task_id == task => return Ok(Ok(())),
        None if sandbox_has_repo(database, workspace, origin)? => {
            bindings.bind(origin, pr, &task, &iso(now)?)?;
            return Ok(Ok(()));
        }
        _ => {}
    }
    let why = "PR repair must target the existing PR-bound owner conversation";
    Ok(Err(why.to_owned()))
}

/// Whether the sandbox of a watch's workspace is deleted, or unknown here.
fn sandbox_gone(database: &Database, workspace: &str) -> Result<bool, Error> {
    let Some(sandbox) = workspace.strip_prefix(SANDBOX_PREFIX) else { return Ok(false) };
    let record = sandbox_record(database, sandbox).map_err(Error::InvalidArgument)?;
    Ok(record.is_nullish() || record.prop("status") == Js::str("removed"))
}

/// Whether the workspace is the sandbox of a part of an open linked plan.
fn in_linked_plan(database: &Database, workspace: &str) -> Result<bool, Error> {
    if !workspace.starts_with(SANDBOX_PREFIX) {
        return Ok(false);
    }
    let plans = Plans::new(database.clone()).map_err(Error::InvalidArgument)?;
    let links = Documents::new(database.clone(), THREADS)?;
    for (project, thread) in plans.threads().map_err(Error::InvalidArgument)? {
        let link = links.get(&project, &thread)?.as_deref().and_then(Js::parse);
        if link.is_some_and(|link| link.prop("workspaceId") == Js::str(workspace)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A look that read the pull request ends a run of failed ones.
fn forget_read_failures(outcome: &mut Js) {
    let mut event = outcome.prop("event");
    if !matches!(event, Js::Obj(_)) {
        return;
    }
    event.remove("readFailures");
    if event.prop("repairStatus").js_string().starts_with(NOT_READ) {
        event.remove("repairStatus");
    }
    outcome.set("event", event);
}

fn sandbox_has_repo(database: &Database, workspace: &str, origin: &str) -> Result<bool, Error> {
    let Some(sandbox) = workspace.strip_prefix(SANDBOX_PREFIX) else { return Ok(false) };
    let record = sandbox_record(database, sandbox).map_err(Error::InvalidArgument)?;
    let args = Js::obj(vec![("record", record), ("originId", Js::str(origin))]);
    let repo = rule("pullRequests.repoInfo", args).map_err(Error::InvalidArgument)?;
    Ok(!repo.is_nullish())
}

/// What the outcome of a look leads to, by the row as it is now. Everything it
/// changes is written here, in one transaction.
fn decide(
    database: &Database,
    id: &str,
    outcome: Js,
    before: &Trigger,
    manual: bool,
    now: f64,
) -> Result<Next, Error> {
    let mut next = Next::default();
    let Some(mut stored) = Watch::read(database, id)? else { return Ok(next) };
    let view = stored.view()?;
    match lifecycle::evaluated_gate(Some(&view), before.revision, manual) {
        EvaluatedGate::Skip => return Ok(next),
        EvaluatedGate::Stale => {
            stored.poll_later(now, 0.0)?;
            stored.save(database)?;
            return Ok(next);
        }
        EvaluatedGate::Continue => {}
    }
    let mut current = stored.clone();
    current.set(&["lastTickAt"], Js::str(iso(now)?));

    let disarm = outcome.prop("autoDisarm");
    if disarm.truthy() {
        let text = |name: &str| disarm.prop(name).js_string();
        let result = disarm.prop("outcome").truthy().then(|| text("outcome"));
        current.set(&["event"], outcome.prop("event"));
        let (patch, event) =
            lifecycle::terminate(&view, &text("status"), &text("reason"), result.as_deref());
        current.apply(patch);
        current.save(database)?;
        next.tell.push(event);
        let settled = outcome.prop("settled");
        if settled.truthy() {
            let merged = settled.prop("status") == Js::str("merged");
            let recheck = recheck_siblings(database, &current.view()?, merged, now)?;
            next.then = Then::Settled(current, settled, recheck);
        }
        return Ok(next);
    }

    let fire = outcome.prop("fire").truthy();
    let head = outcome.prop("event").prop("attemptSha");
    let head = head.truthy().then(|| head.js_string());
    let (route, refusal) = lifecycle::tick_route(&view, fire, head.as_deref(), manual);
    match route {
        TickRoute::DeliverPending => {
            if refusal.is_none() {
                let sending = begin_delivery(&mut current, &mut next, now)?;
                // A retry that is not due yet is no look at the watch.
                let mut row = if sending { current } else { stored };
                row.poll_later(now, 0.0)?;
                row.save(database)?;
            }
        }
        TickRoute::ReleaseStale { delivery_id, reason } => {
            if let Some(patch) = lifecycle::release_stale_repair(&view, &delivery_id, &reason) {
                eprintln!("[coc-server] pull request watch {id} skipped an outdated fix: {reason}");
                stored.apply(patch);
                next.tell.push("trigger-updated");
            }
            stored.poll_later(now, 0.0)?;
            stored.save(database)?;
        }
        TickRoute::Wait | TickRoute::Suppress => {
            current.poll_later(now, 0.0)?;
            current.save(database)?;
        }
        TickRoute::Fire => {
            fire_fix(database, id, stored, current, &outcome, before, manual, now, &mut next)?;
        }
        TickRoute::Observe => {
            current.set(&["event"], outcome.prop("event"));
            current.poll_later(now, 0.0)?;
            current.save(database)?;
            if outcome.prop("retryLimitReached").truthy() || outcome.prop("changed").truthy() {
                next.tell.push("trigger-updated");
            }
            if let Some(note) = keyed_text(&outcome, "notice") {
                next.then = Then::Note(current, note);
            }
        }
    }
    next.refused = next.refused.or(refusal.map(str::to_owned));
    Ok(next)
}

/// Take the pull request's one place for a fix and hold the fix in the watch,
/// ready to be sent; when another has the place, say so on the watch.
#[allow(clippy::too_many_arguments)]
fn fire_fix(
    database: &Database,
    id: &str,
    mut stored: Watch,
    mut current: Watch,
    outcome: &Js,
    before: &Trigger,
    manual: bool,
    now: f64,
    next: &mut Next,
) -> Result<(), Error> {
    let mut event = outcome.prop("event");
    let prompt = match outcome.prop("actionPrompt") {
        Js::Str(prompt) => prompt,
        _ => current.0.prop("action").prop("prompt").js_string(),
    };
    let auto_fix = outcome.prop("prAutoFix").stringify().map(RawValue::from_string).transpose();
    let head = event.prop("attemptSha");
    let receipt = lifecycle::new_repair_delivery(
        &lifecycle::random_uuid(),
        &prompt,
        auto_fix.map_err(invalid)?.as_deref(),
        head.truthy().then(|| head.js_string()).as_deref(),
    );
    event.set("repairDelivery", parse(&receipt)?);
    current.set(&["event"], event);
    let kind = outcome.prop("repairKind");
    let kind = kind.truthy().then(|| kind.js_string());
    let all = all(database)?;
    let latest = stored.view()?;
    let expected = ClaimExpectation {
        status: latest.status.clone(),
        revision: latest.revision,
        last_tick_at: before.last_tick_at.clone(),
    };
    let wanted = current.view()?.event;
    match lifecycle::claim_writer(id, Some(&latest), &expected, &wanted, kind.as_deref(), &all) {
        Err(blocker) => {
            let known = latest.event.repair_status.as_deref() == Some(blocker);
            stored.set(&["event", "repairStatus"], Js::str(blocker));
            stored.poll_later(now, 0.0)?;
            stored.save(database)?;
            if !known {
                next.tell.push("trigger-updated");
            }
            if manual {
                next.refused = Some(format!("A repair writer already owns this PR: {blocker}"));
            }
        }
        Ok(()) => {
            current.set(&["inFlight"], Js::Bool(true));
            next.tell.push("trigger-fired");
            begin_delivery(&mut current, next, now)?;
            current.poll_later(now, 0.0)?;
            current.save(database)?;
        }
    }
    Ok(())
}

/// Count one more attempt to send the fix `watch` holds; `false` when its next
/// is not due yet.
fn begin_delivery(watch: &mut Watch, next: &mut Next, now: f64) -> Result<bool, Error> {
    match lifecycle::begin_delivery(&watch.view()?, now) {
        DeliveryStart::Skip => return Ok(false),
        DeliveryStart::Exhausted(patch) => {
            watch.apply(patch);
            next.tell.push("trigger-updated");
        }
        DeliveryStart::Attempt(patch) => {
            watch.apply(patch);
            if let Some(receipt) = watch.view()?.event.repair_delivery {
                let (id, attempts) = (receipt.id, receipt.attempts);
                next.then = Then::Deliver(Delivery { watch: watch.clone(), id, attempts });
            }
        }
    }
    Ok(true)
}

/// Have the other watches of a merged pull request's repo look again soon: what
/// they merge into has moved.
fn recheck_siblings(
    database: &Database,
    watch: &Trigger,
    merged: bool,
    now: f64,
) -> Result<Vec<String>, Error> {
    let mut recheck = Vec::new();
    for (id, at) in lifecycle::settled_rechecks(watch, merged, &all(database)?, now) {
        if let Some(mut sibling) = Watch::read(database, &id)? {
            sibling.set(&["nextTickAt"], Js::str(at));
            sibling.save(database)?;
            recheck.push(id);
        }
    }
    Ok(recheck)
}

fn all(database: &Database) -> Result<Vec<Trigger>, Error> {
    trigger::get_all(database)?.iter().map(|row| Watch::of(row)?.view()).collect()
}

/// A stored watch as coc's `trigger-store.ts` reads it.
pub fn watch_of(row: &TriggerRecord) -> Result<Js, Error> {
    Watch::of(row).map(|watch| watch.0)
}

impl Watch {
    fn read(database: &Database, id: &str) -> Result<Option<Self>, Error> {
        trigger::get_by_id(database, id)?.as_ref().map(Self::of).transpose()
    }

    fn of(row: &TriggerRecord) -> Result<Self, Error> {
        let nullable = |text: &Option<String>| text.clone().map_or(Js::Null, Js::Str);
        let mut watch = Js::obj(vec![
            ("id", Js::str(&row.id)),
            ("workspaceId", Js::str(&row.workspace_id)),
            ("processId", Js::str(&row.process_id)),
            ("status", Js::str(&row.status)),
            ("event", parse(&row.event)?),
            ("action", parse(&row.action)?),
            ("inFlight", Js::Bool(row.in_flight)),
            ("createdAt", Js::str(&row.created_at)),
            ("expiresAt", nullable(&row.expires_at)),
            ("lastTickAt", nullable(&row.last_tick_at)),
            ("nextTickAt", nullable(&row.next_tick_at)),
            ("revision", Js::Num(row.revision)),
        ]);
        for (key, text) in [("outcome", &row.outcome), ("outcomeReason", &row.outcome_reason)] {
            if let Some(text) = text {
                watch.set(key, Js::str(text));
            }
        }
        for (key, text) in [("binding", &row.binding), ("delivery", &row.delivery)] {
            if let Some(text) = text {
                watch.set(key, parse(text)?);
            }
        }
        Ok(Self(watch))
    }

    fn save(&self, database: &Database) -> Result<(), Error> {
        trigger::update(database, &self.row())
    }

    fn row(&self) -> TriggerRecord {
        let text = |key: &str| match self.0.prop(key) {
            Js::Str(text) => Some(text),
            _ => None,
        };
        let json =
            |key: &str| Some(self.0.prop(key)).filter(Js::truthy).and_then(|v| v.stringify());
        TriggerRecord {
            id: text("id").unwrap_or_default(),
            workspace_id: text("workspaceId").unwrap_or_default(),
            process_id: text("processId").unwrap_or_default(),
            status: text("status").unwrap_or_default(),
            event: json("event").unwrap_or_default(),
            action: json("action").unwrap_or_default(),
            in_flight: self.0.prop("inFlight").truthy(),
            created_at: text("createdAt").unwrap_or_default(),
            expires_at: text("expiresAt"),
            last_tick_at: text("lastTickAt"),
            next_tick_at: text("nextTickAt"),
            revision: self.0.prop("revision").to_number(),
            binding: json("binding"),
            outcome: text("outcome"),
            outcome_reason: text("outcomeReason"),
            delivery: json("delivery"),
        }
    }

    fn text(&self) -> String {
        self.0.stringify().unwrap_or_default()
    }

    /// The fields the rules read.
    fn view(&self) -> Result<Trigger, Error> {
        Trigger::parse(&self.text()).map_err(Error::InvalidArgument)
    }

    fn set(&mut self, path: &[&str], value: Js) {
        set(&mut self.0, path, value);
    }

    fn apply(&mut self, patch: Patch) {
        for op in patch {
            let value = op
                .value
                .as_deref()
                .map_or(Js::Undef, |value| Js::parse(value).expect("a patch holds JSON"));
            self.set(&op.path, value);
        }
    }

    /// Set the next look one interval after `now`, for a watch that goes on;
    /// the interval doubles with each of `failures` in a row, up to an hour.
    fn poll_later(&mut self, now: f64, failures: f64) -> Result<(), Error> {
        let view = self.view()?;
        if view.status == "active" || lifecycle::has_pending_repair(&view) {
            let interval = lifecycle::poll_interval(&view.event).unwrap_or(f64::NAN);
            let wait = interval * 2f64.powf((failures - 1.0).clamp(0.0, 30.0));
            let wait = if wait > MAX_BACKOFF_MS { interval.max(MAX_BACKOFF_MS) } else { wait };
            self.set(&["nextTickAt"], Js::str(iso(now + wait)?));
        }
        Ok(())
    }
}

/// `target[path[0]][…] = value`.
fn set(target: &mut Js, path: &[&str], value: Js) {
    let Some((key, rest)) = path.split_first() else { return };
    if rest.is_empty() {
        return target.set(key, value);
    }
    let mut inner = target.prop(key);
    set(&mut inner, rest, value);
    target.set(key, inner);
}

fn keyed_text(outcome: &Js, name: &str) -> Option<KeyedText> {
    match (outcome.prop(name).prop("key"), outcome.prop(name).prop("text")) {
        (Js::Str(key), Js::Str(text)) => Some(KeyedText { key, text }),
        _ => None,
    }
}

/// Whether Node added the text to the turn it runs (or had done so). A failure
/// leaves the text for the next look.
async fn node_steers(node: &Upstream, id: &str, watch: &Watch, receipt: &str, text: &str) -> bool {
    let body = json!({ "trigger": watch.text(), "receiptId": receipt, "text": text });
    match rpc::query_and_wait(node, "pr-watch-steer", &body).await {
        Ok(taken) => taken == Value::Bool(true),
        Err(error) => {
            eprintln!("[coc-server] pull request watch {id}: pr-watch-steer failed: {error}");
            false
        }
    }
}

fn iso(ms: f64) -> Result<String, Error> {
    lifecycle::iso_from_ms(ms).map_err(Error::InvalidArgument)
}

fn parse(text: &str) -> Result<Js, Error> {
    Js::parse(text).ok_or_else(|| Error::InvalidArgument("a watch holds invalid JSON".to_owned()))
}

fn invalid(error: serde_json::Error) -> Error {
    Error::InvalidArgument(error.to_string())
}

fn failed(error: String) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error)
}
