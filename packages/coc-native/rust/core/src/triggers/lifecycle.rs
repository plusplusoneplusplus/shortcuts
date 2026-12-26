//! The trigger manager's decisions (`packages/coc/src/server/triggers`):
//! which triggers are watched, the tick gates and route, writer admission
//! across a PR's monitors, the repair receipt's delivery states, completion
//! and stale-request release, terminal stops, sibling rechecks after a
//! merge, the status changes of the PR watch operations and the action
//! executor's route.
//!
//! Every function is pure. A state change is an ordered [`Patch`]: the
//! caller assigns each value to the path on its own JavaScript object, in
//! order, so the persisted key order is the one the old TypeScript wrote
//! (an assignment keeps an existing key's slot, a new key goes last, and
//! `None` assigns `undefined`, which `JSON.stringify` drops). Timers,
//! store writes, change events and provider calls stay in coc.

use std::collections::BTreeMap;

use crate::transcripts::json::non_empty;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::js_text::slice_units;

/// Default CI-failure poll cadence (~60 s).
pub const DEFAULT_CI_POLL_INTERVAL_MS: f64 = 60_000.0;
/// Minimum poll cadence (10 s).
pub const MIN_POLL_INTERVAL_MS: f64 = 10_000.0;
/// Default trigger TTL (3 days).
pub const DEFAULT_TRIGGER_TTL_MS: f64 = 3.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// Conflict repairs across a PR's monitors, whichever head they target.
pub const MAX_CONFLICT_FIX_TOTAL: f64 = 10.0;
/// After a monitored PR merges, other monitored PRs of its origin are
/// re-checked this soon (their base probably moved).
pub const BASE_MOVED_RECHECK_MS: f64 = 15_000.0;
/// Delivery attempts of one repair receipt.
const MAX_DELIVERY_ATTEMPTS: f64 = 2.0;

const DEFAULT_CLAIM_BLOCKER: &str = "Waiting for the existing PR repair writer";
const CONFLICT_ALREADY_ATTEMPTED: &str =
    "This PR/head/base conflict already has a repair attempt; inspect its owner chat";
const CONFLICT_BUDGET_EXHAUSTED: &str =
    "PR conflict repair budget exhausted across owner monitors; human action required";
const REPAIR_IN_FLIGHT: &str = "A repair is already in flight for this PR";

// ---------------------------------------------------------------------------
// The trigger as the decisions read it
// ---------------------------------------------------------------------------

/// A repair receipt (`event.repairDelivery`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairDelivery {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub attempts: f64,
    #[serde(default)]
    pub retry_at: Option<f64>,
    #[serde(default)]
    pub head_sha: Option<String>,
}

/// The fields of a trigger's `event` the decisions read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerEvent {
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub monitor: Option<String>,
    #[serde(default)]
    pub origin_id: Option<String>,
    #[serde(default)]
    pub pr_id: Option<String>,
    #[serde(default)]
    pub poll_interval_ms: Option<f64>,
    #[serde(default)]
    pub repair_scope: Option<String>,
    #[serde(default)]
    pub pr_key: Option<String>,
    #[serde(default)]
    pub repair_status: Option<String>,
    #[serde(default)]
    pub conflict_attempts: Option<BTreeMap<String, f64>>,
    #[serde(default)]
    pub conflict_attempt_key: Option<String>,
    #[serde(default)]
    pub conflict_awaiting_head: Option<String>,
    #[serde(default)]
    pub repair_delivery: Option<RepairDelivery>,
    #[serde(default)]
    pub attempt_sha: Option<String>,
}

impl TriggerEvent {
    /// `event.monitor === 'ci-failure'`.
    pub fn is_ci(&self) -> bool {
        self.monitor.as_deref() == Some("ci-failure")
    }

    fn conflict_total(&self) -> f64 {
        self.conflict_attempts.as_ref().map_or(0.0, |attempts| attempts.values().sum())
    }
}

/// The fields of a trigger's `action` the decisions read.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerAction {
    #[serde(default)]
    pub process_id: String,
}

/// The fields of a trigger the decisions read (parsed from its JSON).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub workspace_id: String,
    #[serde(default)]
    pub process_id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub event: TriggerEvent,
    #[serde(default)]
    pub action: TriggerAction,
    #[serde(default)]
    pub in_flight: bool,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub last_tick_at: Option<String>,
    #[serde(default)]
    pub next_tick_at: Option<String>,
    #[serde(default)]
    pub revision: f64,
    /// Any non-null binding (a Sentinel to-do rule); JSON `null` reads as `None`.
    #[serde(default)]
    pub binding: Option<Value>,
}

impl Trigger {
    /// Parse a trigger from its JSON text.
    pub fn parse(json: &str) -> Result<Self, String> {
        serde_json::from_str(json).map_err(|error| format!("Invalid trigger JSON: {error}"))
    }

    pub fn delivery(&self) -> Option<&RepairDelivery> {
        if self.event.is_ci() {
            self.event.repair_delivery.as_ref()
        } else {
            None
        }
    }
}

// ---------------------------------------------------------------------------
// Patches and JavaScript values
// ---------------------------------------------------------------------------

/// One assignment: `target[path[0]]...[path[n-1]] = value` (`None` is `undefined`).
#[derive(Clone, Debug, PartialEq)]
pub struct PatchOp {
    pub path: Vec<&'static str>,
    /// JSON text of the value.
    pub value: Option<String>,
}

/// Ordered assignments.
pub type Patch = Vec<PatchOp>;

fn set(path: &[&'static str], value: &impl Serialize) -> PatchOp {
    PatchOp {
        path: path.to_vec(),
        value: Some(serde_json::to_string(value).expect("serializable patch value")),
    }
}

fn unset(path: &[&'static str]) -> PatchOp {
    PatchOp { path: path.to_vec(), value: None }
}

/// A JavaScript number as `JSON.stringify` writes it (`null` when not finite).
pub fn js_number(value: f64) -> Value {
    if !value.is_finite() {
        Value::Null
    } else if value.fract() == 0.0 && value.abs() < 9.007_199_254_740_992e15 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

/// `new Date(ms).toISOString()`; `Err("Invalid time value")` where
/// JavaScript throws its `RangeError`.
pub fn iso_from_ms(ms: f64) -> Result<String, String> {
    let ms = ms.trunc();
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err("Invalid time value".into());
    }
    let ts = jiff::Timestamp::from_millisecond(ms as i64).map_err(|_| "Invalid time value")?;
    let year = ts.to_zoned(jiff::tz::TimeZone::UTC).year();
    if !(0..=9999).contains(&year) {
        // Expanded years (`+275760-...`) never occur for the clock values here.
        return Err("Invalid time value".into());
    }
    Ok(crate::providers::util::iso_from_millis(ms as i64))
}

/// `Date.parse(value)` for the ISO timestamps triggers carry; NaN otherwise.
fn date_parse(value: &str) -> f64 {
    crate::providers::util::millis(value).map_or(f64::NAN, |ms| ms as f64)
}

// ---------------------------------------------------------------------------
// Watching
// ---------------------------------------------------------------------------

/// Whether a trigger's TTL has elapsed; a never-expiring one never does.
pub fn is_trigger_expired(expires_at: Option<&str>, now: f64) -> bool {
    match expires_at {
        // `now >= NaN` is false for an unparsable date.
        Some(value) => now >= date_parse(value),
        None => false,
    }
}

/// Only unbound CI monitors run; stored to-do wake rules stay inert.
pub fn event_allowed(trigger: &Trigger) -> bool {
    trigger.event.is_ci() && trigger.binding.is_none()
}

/// A paused monitor whose repair receipt still waits to be delivered.
pub fn has_pending_repair(trigger: &Trigger) -> bool {
    trigger.status == "paused"
        && trigger.in_flight
        && trigger.delivery().is_some_and(|receipt| receipt.state == "pending")
}

/// Whether the manager keeps a timer for the trigger.
pub fn is_watched(trigger: &Trigger) -> bool {
    event_allowed(trigger) && (trigger.status == "active" || has_pending_repair(trigger))
}

/// The event's poll cadence (`None` for a monitor without one).
pub fn poll_interval(event: &TriggerEvent) -> Option<f64> {
    if event.kind == "condition-monitor" {
        event.poll_interval_ms
    } else {
        Some(DEFAULT_CI_POLL_INTERVAL_MS)
    }
}

fn runnable(trigger: &Trigger, manual_ci: bool) -> bool {
    trigger.status == "active"
        || (manual_ci && trigger.status == "paused")
        || has_pending_repair(trigger)
}

// ---------------------------------------------------------------------------
// Ticks
// ---------------------------------------------------------------------------

/// Before evaluating a tick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TickGate {
    Skip,
    /// TTL elapsed: stop as `expired` ("TTL exceeded").
    Expire,
    Evaluate,
}

pub fn tick_gate(trigger: &Trigger, manual_ci: bool, now: f64) -> TickGate {
    if !event_allowed(trigger) || !runnable(trigger, manual_ci) {
        TickGate::Skip
    } else if is_trigger_expired(trigger.expires_at.as_deref(), now) {
        TickGate::Expire
    } else {
        TickGate::Evaluate
    }
}

/// After the evaluator answered, against the re-read trigger.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EvaluatedGate {
    Skip,
    /// Edited while evaluating: the outcome is stale; reschedule.
    Stale,
    Continue,
}

pub fn evaluated_gate(current: Option<&Trigger>, revision: f64, manual_ci: bool) -> EvaluatedGate {
    let Some(current) = current.filter(|current| runnable(current, manual_ci)) else {
        return EvaluatedGate::Skip;
    };
    if current.revision != revision {
        EvaluatedGate::Stale
    } else if !event_allowed(current) {
        EvaluatedGate::Skip
    } else {
        EvaluatedGate::Continue
    }
}

/// What a tick does with the evaluator's outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TickRoute {
    /// Retry delivering the pending receipt.
    DeliverPending,
    /// The pending receipt targets a head the PR moved past: release it.
    ReleaseStale { delivery_id: String, reason: String },
    /// A blocked receipt waits for a person.
    Wait,
    /// Claim the PR's writer and fire.
    Fire,
    /// A repair is in flight: keep the old state so the transition is re-seen.
    Suppress,
    /// Record the observed state.
    Observe,
}

/// The route, and the error a manual repair throws on it.
pub fn tick_route(
    current: &Trigger,
    fire: bool,
    seen_head: Option<&str>,
    manual_ci: bool,
) -> (TickRoute, Option<&'static str>) {
    let receipt = current.delivery().filter(|_| current.in_flight);
    match receipt {
        Some(receipt) if receipt.state == "pending" => {
            if manual_ci {
                return (TickRoute::DeliverPending, Some(REPAIR_IN_FLIGHT));
            }
            if let (Some(pending), Some(seen)) =
                (non_empty(receipt.head_sha.as_deref()), non_empty(seen_head))
            {
                if seen != pending {
                    return (
                        TickRoute::ReleaseStale {
                            delivery_id: receipt.id.clone(),
                            reason: newer_commit(seen),
                        },
                        None,
                    );
                }
            }
            return (TickRoute::DeliverPending, None);
        }
        Some(receipt) if receipt.state == "blocked" => return (TickRoute::Wait, None),
        _ => {}
    }
    match (fire, current.in_flight) {
        (true, false) => (TickRoute::Fire, None),
        (true, true) => (TickRoute::Suppress, manual_ci.then_some(REPAIR_IN_FLIGHT)),
        _ => (TickRoute::Observe, None),
    }
}

fn newer_commit(head: &str) -> String {
    format!("a newer commit {} was pushed", slice_units(head, 7))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NewReceipt<'a> {
    id: &'a str,
    prompt: &'a str,
    state: &'static str,
    attempts: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pr_auto_fix: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    head_sha: Option<&'a str>,
}

/// JSON text of the durable receipt a fire records on the next event.
pub fn new_repair_delivery(
    id: &str,
    prompt: &str,
    pr_auto_fix: Option<&RawValue>,
    attempt_sha: Option<&str>,
) -> String {
    serde_json::to_string(&NewReceipt {
        id,
        prompt,
        state: "pending",
        attempts: 0,
        pr_auto_fix,
        head_sha: non_empty(attempt_sha),
    })
    .expect("serializable receipt")
}

/// What the tick expected the stored trigger to still be.
#[derive(Clone, Debug, Default)]
pub struct ClaimExpectation {
    pub status: String,
    pub revision: f64,
    pub last_tick_at: Option<String>,
}

/// Writer admission inside the store transaction: one repair writer per PR
/// across every monitor (by provider PR key, else origin and PR id), and a
/// conflict repairs once per PR/head/base and at most
/// [`MAX_CONFLICT_FIX_TOTAL`] times across them. `Err` is the blocker
/// shown as the monitor's repair status.
pub fn claim_writer(
    id: &str,
    latest: Option<&Trigger>,
    expected: &ClaimExpectation,
    event: &TriggerEvent,
    repair_kind: Option<&str>,
    all: &[Trigger],
) -> Result<(), &'static str> {
    let Some(latest) = latest else {
        return Err(DEFAULT_CLAIM_BLOCKER);
    };
    if latest.in_flight
        || latest.status != expected.status
        || latest.revision != expected.revision
        || latest.last_tick_at != expected.last_tick_at
    {
        return Err(DEFAULT_CLAIM_BLOCKER);
    }
    if !event.is_ci() {
        return Ok(());
    }
    let pr_key = non_empty(event.pr_key.as_deref());
    let peers: Vec<&Trigger> = all
        .iter()
        .filter(|t| {
            t.id != id
                && t.event.is_ci()
                && ((pr_key.is_some() && t.event.pr_key.as_deref() == pr_key)
                    || (t.event.origin_id == event.origin_id && t.event.pr_id == event.pr_id))
        })
        .collect();
    if peers.iter().any(|t| t.in_flight) {
        return Err(DEFAULT_CLAIM_BLOCKER);
    }
    if let (Some("conflict"), Some(key)) =
        (repair_kind, non_empty(event.conflict_attempt_key.as_deref()))
    {
        let previous = peers.iter().any(|t| {
            t.event
                .conflict_attempts
                .as_ref()
                .and_then(|attempts| attempts.get(key))
                .copied()
                .unwrap_or(0.0)
                > 0.0
        });
        let total = std::iter::once(latest)
            .chain(peers.iter().copied())
            .map(|t| if t.event.is_ci() { t.event.conflict_total() } else { 0.0 })
            .sum::<f64>();
        if previous {
            return Err(CONFLICT_ALREADY_ATTEMPTED);
        }
        if total >= MAX_CONFLICT_FIX_TOTAL {
            return Err(CONFLICT_BUDGET_EXHAUSTED);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Repair delivery
// ---------------------------------------------------------------------------

/// Before one delivery attempt of the pending receipt.
#[derive(Clone, Debug, PartialEq)]
pub enum DeliveryStart {
    Skip,
    /// Out of attempts: the receipt is blocked (persist and emit).
    Exhausted(Patch),
    /// Count the attempt (persist), then deliver.
    Attempt(Patch),
}

const RECEIPT: [&str; 2] = ["event", "repairDelivery"];

fn receipt_path(field: &'static str) -> [&'static str; 3] {
    [RECEIPT[0], RECEIPT[1], field]
}

/// A trigger as a restart finds it: whether the fix it holds can be sent now.
/// A try that was cut off neither failed nor ended, and the chat takes a
/// receipt once, so the patch counts only the tries that failed.
pub fn resume_delivery(trigger: &Trigger, now: f64) -> Option<Patch> {
    let receipt = trigger.delivery().filter(|receipt| receipt.state == "pending")?;
    if !trigger.in_flight || receipt.retry_at.unwrap_or(0.0) > now {
        return None;
    }
    // The second failure ends the tries, so there was one at most.
    let failed = receipt.attempts.min(f64::from(u8::from(receipt.retry_at.is_some())));
    Some(vec![set(&receipt_path("attempts"), &js_number(failed))])
}

pub fn begin_delivery(trigger: &Trigger, now: f64) -> DeliveryStart {
    let Some(receipt) = trigger.delivery() else {
        return DeliveryStart::Skip;
    };
    if receipt.state != "pending" || receipt.retry_at.unwrap_or(0.0) > now {
        return DeliveryStart::Skip;
    }
    if receipt.attempts >= MAX_DELIVERY_ATTEMPTS {
        return DeliveryStart::Exhausted(vec![
            set(&receipt_path("state"), &"blocked"),
            set(
                &["event", "repairStatus"],
                &"Repair delivery exhausted or ambiguous; inspect the owner chat before retrying",
            ),
        ]);
    }
    DeliveryStart::Attempt(vec![set(&receipt_path("attempts"), &js_number(receipt.attempts + 1.0))])
}

/// The re-read trigger after its receipt was admitted: `disarm` when it is
/// paused (its watch ends with this repair).
pub fn delivery_admitted(current: &Trigger, receipt_id: &str) -> Option<(Patch, bool)> {
    current.delivery().filter(|receipt| receipt.id == receipt_id)?;
    let mut patch = vec![set(&receipt_path("state"), &"admitted")];
    let paused = current.status == "paused";
    if paused {
        patch.push(set(&["nextTickAt"], &Value::Null));
    }
    Some((patch, paused))
}

/// The re-read trigger after delivering its receipt failed; `attempts` is
/// the receipt's count including this attempt.
pub fn delivery_failed(
    current: &Trigger,
    receipt_id: &str,
    attempts: f64,
    now: f64,
) -> Option<Patch> {
    current.delivery().filter(|receipt| receipt.id == receipt_id)?;
    let exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
    let poll = current.event.poll_interval_ms.unwrap_or(f64::NAN);
    Some(vec![
        set(&receipt_path("state"), &if exhausted { "blocked" } else { "pending" }),
        set(&receipt_path("retryAt"), &js_number(now + 2.0 * poll)),
        set(
            &["event", "repairStatus"],
            &if exhausted {
                "Repair delivery exhausted or ambiguous; check owner chat and permissions before retrying"
            } else {
                "Repair delivery failed; backing off with the same durable receipt"
            },
        ),
    ])
}

/// An in-flight action finished. `None`: nothing to change (not in flight,
/// or a completion for another receipt).
pub fn complete_action(
    trigger: &Trigger,
    success: bool,
    delivery_id: Option<&str>,
) -> Option<Patch> {
    if !trigger.in_flight {
        return None;
    }
    if let Some(receipt) = trigger.delivery() {
        if Some(receipt.id.as_str()) != delivery_id {
            return None;
        }
    }
    let mut patch =
        vec![set(&["inFlight"], &false), set(&["revision"], &js_number(trigger.revision + 1.0))];
    if trigger.event.is_ci() {
        let status = if success {
            "Repair completed; waiting for the provider head and fresh CI"
        } else {
            "Repair failed or resolution is ambiguous; human action required"
        };
        patch.push(unset(&RECEIPT));
        patch.push(set(&["event", "repairStatus"], &status));
        if !success && non_empty(trigger.event.conflict_awaiting_head.as_deref()).is_some() {
            patch.push(set(&["event", "conflictBlocked"], &status));
        }
    }
    Some(patch)
}

/// A trigger as a restart finds it, when nothing works on the fix it sent any
/// more: `ended` says how the turn that got the fix went, `None` that no turn
/// did. What became of a fix that the chat took but doesn't have is not known.
pub fn settle_cut_off(trigger: &Trigger, ended: Option<bool>) -> Option<Patch> {
    let receipt = trigger.delivery().filter(|_| trigger.in_flight && trigger.event.is_ci())?;
    match ended {
        Some(success) => complete_action(trigger, success, Some(&receipt.id)),
        None if receipt.state == "admitted" => Some(vec![
            set(&receipt_path("state"), &"blocked"),
            set(
                &["event", "repairStatus"],
                &"Repair writer recovery is ambiguous; inspect the owner chat before retrying",
            ),
        ]),
        None => None,
    }
}

/// A PR's state and head as the provider reports them now.
#[derive(Clone, Debug, Default)]
pub struct PrHead {
    pub pr_status: String,
    pub head_sha: Option<String>,
}

/// Whether a waiting repair request still applies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StaleCheck {
    Current,
    Stale(String),
    /// Read the PR (when the caller can) and ask again with it.
    ReadPr,
}

pub fn stale_repair_check(
    trigger: Option<&Trigger>,
    delivery_id: &str,
    can_read: bool,
    pr: Option<&PrHead>,
) -> StaleCheck {
    let Some(trigger) = trigger else {
        return StaleCheck::Current;
    };
    let Some(receipt) = trigger.delivery().filter(|receipt| receipt.id == delivery_id) else {
        return StaleCheck::Current;
    };
    if trigger.status == "disarmed" {
        return StaleCheck::Stale("the PR monitor is off".into());
    }
    if !can_read {
        return StaleCheck::Current;
    }
    let Some(pr) = pr else {
        return StaleCheck::ReadPr;
    };
    if pr.pr_status == "merged" || pr.pr_status == "closed" {
        return StaleCheck::Stale(format!("the PR is {}", pr.pr_status));
    }
    if let (Some(pending), Some(head)) =
        (non_empty(receipt.head_sha.as_deref()), non_empty(pr.head_sha.as_deref()))
    {
        if head != pending {
            return StaleCheck::Stale(newer_commit(head));
        }
    }
    StaleCheck::Current
}

/// Drop an outdated request that never ran.
pub fn release_stale_repair(trigger: &Trigger, delivery_id: &str, reason: &str) -> Option<Patch> {
    trigger.delivery().filter(|receipt| receipt.id == delivery_id)?;
    Some(vec![
        set(&["inFlight"], &false),
        set(&["revision"], &js_number(trigger.revision + 1.0)),
        unset(&RECEIPT),
        set(&["event", "repairStatus"], &format!("Skipped an outdated fix request: {reason}")),
    ])
}

/// Terminal stop (`disarmed` / `expired`) and the change event it emits.
pub fn terminate(
    trigger: &Trigger,
    status: &str,
    reason: &str,
    outcome: Option<&str>,
) -> (Patch, &'static str) {
    let mut patch = vec![set(&["status"], &status), set(&["nextTickAt"], &Value::Null)];
    if let Some(outcome) = non_empty(outcome) {
        patch.push(set(&["outcome"], &outcome));
        patch.push(set(&["outcomeReason"], &reason));
        patch.push(set(&["revision"], &js_number(trigger.revision + 1.0)));
    }
    (patch, if status == "expired" { "trigger-expired" } else { "trigger-disarmed" })
}

/// After a monitored PR merged: the active monitors of the same origin to
/// re-check soon, with their new `nextTickAt`, in `all`'s order.
pub fn settled_rechecks(
    trigger: &Trigger,
    merged: bool,
    all: &[Trigger],
    now: f64,
) -> Vec<(String, String)> {
    if !merged || !trigger.event.is_ci() {
        return Vec::new();
    }
    let soon = now + BASE_MOVED_RECHECK_MS;
    let Ok(at) = iso_from_ms(soon) else {
        return Vec::new();
    };
    all.iter()
        .filter(|sibling| {
            sibling.id != trigger.id
                && sibling.status == "active"
                && sibling.event.is_ci()
                && sibling.event.origin_id == trigger.event.origin_id
                && event_allowed(sibling)
        })
        .filter(|sibling| {
            let due = non_empty(sibling.next_tick_at.as_deref()).map_or(f64::NAN, date_parse);
            due.is_nan() || due > soon
        })
        .map(|sibling| (sibling.id.clone(), at.clone()))
        .collect()
}

/// The once-per-key receipt id of an owner-thread note
/// (`pr-repair-notice`) or conflict heads-up (`pr-conflict-steer`).
pub fn receipt_id(prefix: &str, trigger_id: &str, key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{prefix}:{trigger_id}:{}", &hex[..16])
}

// ---------------------------------------------------------------------------
// Watch operations (pause / resume / stop / delete)
// ---------------------------------------------------------------------------

/// A status change of a PR watch.
#[derive(Clone, Debug, PartialEq)]
pub struct StatusChange {
    pub patch: Patch,
    /// Arm the timer (`true`) or disarm it (`false`).
    pub arm: bool,
    pub emit: &'static str,
    /// The message returned to the caller (resuming an expired watch).
    pub error: Option<&'static str>,
}

/// `target` is `active`, `paused` or `disarmed`.
pub fn set_status(trigger: &Trigger, target: &str, now: f64) -> Result<StatusChange, String> {
    let revision = set(&["revision"], &js_number(trigger.revision + 1.0));
    if target == "active" {
        if is_trigger_expired(trigger.expires_at.as_deref(), now) {
            return Ok(StatusChange {
                patch: vec![
                    revision,
                    set(&["status"], &"expired"),
                    set(&["nextTickAt"], &Value::Null),
                ],
                arm: false,
                emit: "trigger-expired",
                error: Some("Trigger has expired and cannot be resumed"),
            });
        }
        let next = iso_from_ms(now + poll_interval(&trigger.event).unwrap_or(f64::NAN))?;
        return Ok(StatusChange {
            patch: vec![revision, set(&["status"], &"active"), set(&["nextTickAt"], &next)],
            arm: true,
            emit: "trigger-updated",
            error: None,
        });
    }
    Ok(StatusChange {
        patch: vec![revision, set(&["status"], &target), set(&["nextTickAt"], &Value::Null)],
        arm: false,
        emit: if target == "paused" { "trigger-paused" } else { "trigger-disarmed" },
        error: None,
    })
}

/// Delete a watch: the stop to record, and whether the row must stay
/// (a fix in flight keeps it, disarmed, until it lands).
pub fn remove(trigger: &Trigger) -> (Patch, bool) {
    (
        vec![
            set(&["status"], &"disarmed"),
            set(&["revision"], &js_number(trigger.revision + 1.0)),
            set(&["nextTickAt"], &Value::Null),
        ],
        trigger.in_flight,
    )
}

// ---------------------------------------------------------------------------
// Action executor route
// ---------------------------------------------------------------------------

/// How the action executor delivers a trigger's message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionRoute {
    /// Verify the PR-bound owner conversation first.
    pub owner_check: bool,
    /// Thrown after the owner check.
    pub error: Option<&'static str>,
    /// Admit through the durable owner-scoped repair delivery.
    pub durable: bool,
}

pub fn action_route(trigger: &Trigger, has_durable_admission: bool) -> ActionRoute {
    let bound = trigger.binding.is_some();
    if !bound && trigger.event.is_ci() {
        let has_receipt = trigger.event.repair_delivery.is_some();
        if trigger.event.repair_scope.as_deref() == Some("ci-and-conflicts")
            && (!has_durable_admission || !has_receipt)
        {
            return ActionRoute {
                owner_check: true,
                error: Some("Conflict repair requires durable owner-scoped admission"),
                durable: false,
            };
        }
        return ActionRoute {
            owner_check: true,
            error: None,
            durable: has_durable_admission && has_receipt,
        };
    }
    ActionRoute {
        owner_check: false,
        error: bound.then_some("Sentinel wake rules were removed"),
        durable: false,
    }
}

/// `crypto.randomUUID()`: a random v4 UUID for receipt and trigger ids.
pub fn random_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}
