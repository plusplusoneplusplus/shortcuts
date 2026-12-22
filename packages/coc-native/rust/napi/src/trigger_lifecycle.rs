//! N-API bindings for coc's trigger lifecycle decisions
//! (`core::triggers::lifecycle` and `core::triggers::create`): tick gates
//! and route, PR writer admission, repair receipt delivery, completion,
//! stale-request release, terminal stops, sibling rechecks, PR watch
//! status changes, the action executor's route and trigger creation.
//! Triggers cross as JSON text; state changes come back as ordered
//! patches. `src/trigger-lifecycle.ts` wraps them.

use coc_native_core::triggers::create;
use coc_native_core::triggers::lifecycle::{
    self, ClaimExpectation, DeliveryStart, EvaluatedGate, Patch, PrHead, StaleCheck, TickGate,
    TickRoute, Trigger, TriggerEvent,
};
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::value::RawValue;

fn invalid(message: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, message.into())
}

fn trigger(json: &str) -> Result<Trigger> {
    Trigger::parse(json).map_err(invalid)
}

fn triggers(list: &[String]) -> Result<Vec<Trigger>> {
    list.iter().map(|json| trigger(json)).collect()
}

/// One ordered assignment: `target[path...] = JSON.parse(value)`, or
/// `undefined` when `value` is absent.
#[napi(object)]
pub struct NativeTriggerPatchOp {
    pub path: Vec<String>,
    pub value: Option<String>,
}

fn patch_out(patch: Patch) -> Vec<NativeTriggerPatchOp> {
    patch
        .into_iter()
        .map(|op| NativeTriggerPatchOp {
            path: op.path.into_iter().map(str::to_owned).collect(),
            value: op.value,
        })
        .collect()
}

/// Whether a trigger's TTL has elapsed (`null` never expires).
#[napi]
pub fn trigger_is_expired(expires_at: Option<String>, now: f64) -> bool {
    lifecycle::is_trigger_expired(expires_at.as_deref(), now)
}

/// Whether the manager keeps a timer for the trigger.
#[napi]
pub fn trigger_is_watched(trigger_json: String) -> Result<bool> {
    Ok(lifecycle::is_watched(&trigger(&trigger_json)?))
}

/// A paused monitor whose repair receipt still waits to be delivered.
#[napi]
pub fn trigger_has_pending_repair(trigger_json: String) -> Result<bool> {
    Ok(lifecycle::has_pending_repair(&trigger(&trigger_json)?))
}

/// The trigger's poll cadence (undefined for a monitor without one).
#[napi]
pub fn trigger_poll_interval(trigger_json: String) -> Result<Option<f64>> {
    Ok(lifecycle::poll_interval(&trigger(&trigger_json)?.event))
}

/// `skip`, `expire` or `evaluate`.
#[napi]
pub fn trigger_tick_gate(trigger_json: String, manual_ci: bool, now: f64) -> Result<String> {
    Ok(match lifecycle::tick_gate(&trigger(&trigger_json)?, manual_ci, now) {
        TickGate::Skip => "skip",
        TickGate::Expire => "expire",
        TickGate::Evaluate => "evaluate",
    }
    .into())
}

/// `skip`, `stale` or `continue`, for the trigger re-read after evaluating.
#[napi]
pub fn trigger_evaluated_gate(
    current_json: Option<String>,
    revision: f64,
    manual_ci: bool,
) -> Result<String> {
    let current = current_json.as_deref().map(trigger).transpose()?;
    Ok(match lifecycle::evaluated_gate(current.as_ref(), revision, manual_ci) {
        EvaluatedGate::Skip => "skip",
        EvaluatedGate::Stale => "stale",
        EvaluatedGate::Continue => "continue",
    }
    .into())
}

/// What a tick does with the evaluator's outcome.
#[napi(object)]
pub struct NativeTriggerTickRoute {
    /// `deliverPending`, `releaseStale`, `wait`, `fire`, `suppress` or `observe`.
    pub route: String,
    pub delivery_id: Option<String>,
    pub reason: Option<String>,
    /// Thrown by a manual repair.
    pub error: Option<String>,
}

#[napi]
pub fn trigger_tick_route(
    current_json: String,
    fire: bool,
    seen_head: Option<String>,
    manual_ci: bool,
) -> Result<NativeTriggerTickRoute> {
    let (route, error) =
        lifecycle::tick_route(&trigger(&current_json)?, fire, seen_head.as_deref(), manual_ci);
    let (name, delivery_id, reason) = match route {
        TickRoute::DeliverPending => ("deliverPending", None, None),
        TickRoute::ReleaseStale { delivery_id, reason } => {
            ("releaseStale", Some(delivery_id), Some(reason))
        }
        TickRoute::Wait => ("wait", None, None),
        TickRoute::Fire => ("fire", None, None),
        TickRoute::Suppress => ("suppress", None, None),
        TickRoute::Observe => ("observe", None, None),
    };
    Ok(NativeTriggerTickRoute {
        route: name.into(),
        delivery_id,
        reason,
        error: error.map(str::to_owned),
    })
}

/// JSON text of a fresh durable repair receipt (random id).
#[napi]
pub fn trigger_new_repair_delivery(
    prompt: String,
    pr_auto_fix_json: Option<String>,
    attempt_sha: Option<String>,
) -> Result<String> {
    let fix = pr_auto_fix_json
        .map(RawValue::from_string)
        .transpose()
        .map_err(|error| invalid(format!("Invalid prAutoFix JSON: {error}")))?;
    let id = lifecycle::random_uuid();
    Ok(lifecycle::new_repair_delivery(&id, &prompt, fix.as_deref(), attempt_sha.as_deref()))
}

/// What the tick expected the stored trigger to still be.
#[napi(object)]
pub struct NativeTriggerClaimExpectation {
    pub status: String,
    pub revision: f64,
    pub last_tick_at: Option<String>,
}

/// Writer admission: `null` when claimed, else the blocker text.
#[napi]
pub fn trigger_claim_writer(
    id: String,
    latest_json: Option<String>,
    expected: NativeTriggerClaimExpectation,
    event_json: String,
    repair_kind: Option<String>,
    all_json: Vec<String>,
) -> Result<Option<String>> {
    let latest = latest_json.as_deref().map(trigger).transpose()?;
    let event: TriggerEvent = serde_json::from_str(&event_json)
        .map_err(|error| invalid(format!("Invalid event JSON: {error}")))?;
    let expected = ClaimExpectation {
        status: expected.status,
        revision: expected.revision,
        last_tick_at: expected.last_tick_at,
    };
    Ok(lifecycle::claim_writer(
        &id,
        latest.as_ref(),
        &expected,
        &event,
        repair_kind.as_deref(),
        &triggers(&all_json)?,
    )
    .err()
    .map(str::to_owned))
}

/// Before one delivery attempt: `skip`, `exhausted` or `attempt`, with its patch.
#[napi(object)]
pub struct NativeTriggerDeliveryStart {
    pub kind: String,
    pub patch: Vec<NativeTriggerPatchOp>,
}

#[napi]
pub fn trigger_begin_delivery(
    trigger_json: String,
    now: f64,
) -> Result<NativeTriggerDeliveryStart> {
    let (kind, patch) = match lifecycle::begin_delivery(&trigger(&trigger_json)?, now) {
        DeliveryStart::Skip => ("skip", Vec::new()),
        DeliveryStart::Exhausted(patch) => ("exhausted", patch),
        DeliveryStart::Attempt(patch) => ("attempt", patch),
    };
    Ok(NativeTriggerDeliveryStart { kind: kind.into(), patch: patch_out(patch) })
}

#[napi(object)]
pub struct NativeTriggerDeliveryAdmitted {
    pub patch: Vec<NativeTriggerPatchOp>,
    /// Cancel the timer (a paused watch ends with this repair).
    pub disarm: bool,
}

#[napi]
pub fn trigger_delivery_admitted(
    current_json: String,
    receipt_id: String,
) -> Result<Option<NativeTriggerDeliveryAdmitted>> {
    Ok(lifecycle::delivery_admitted(&trigger(&current_json)?, &receipt_id)
        .map(|(patch, disarm)| NativeTriggerDeliveryAdmitted { patch: patch_out(patch), disarm }))
}

#[napi]
pub fn trigger_delivery_failed(
    current_json: String,
    receipt_id: String,
    attempts: f64,
    now: f64,
) -> Result<Option<Vec<NativeTriggerPatchOp>>> {
    Ok(lifecycle::delivery_failed(&trigger(&current_json)?, &receipt_id, attempts, now)
        .map(patch_out))
}

#[napi]
pub fn trigger_complete_action(
    trigger_json: String,
    success: bool,
    delivery_id: Option<String>,
) -> Result<Option<Vec<NativeTriggerPatchOp>>> {
    Ok(lifecycle::complete_action(&trigger(&trigger_json)?, success, delivery_id.as_deref())
        .map(patch_out))
}

/// A PR's state and head as the provider reports them now.
#[napi(object)]
pub struct NativeTriggerPrHead {
    pub pr_status: String,
    pub head_sha: Option<String>,
}

/// `current`, `stale` (with the reason) or `readPr`.
#[napi(object)]
pub struct NativeTriggerStaleCheck {
    pub kind: String,
    pub reason: Option<String>,
}

#[napi]
pub fn trigger_stale_repair_check(
    trigger_json: Option<String>,
    delivery_id: String,
    can_read: bool,
    pr: Option<NativeTriggerPrHead>,
) -> Result<NativeTriggerStaleCheck> {
    let found = trigger_json.as_deref().map(trigger).transpose()?;
    let pr = pr.map(|pr| PrHead { pr_status: pr.pr_status, head_sha: pr.head_sha });
    let (kind, reason) =
        match lifecycle::stale_repair_check(found.as_ref(), &delivery_id, can_read, pr.as_ref()) {
            StaleCheck::Current => ("current", None),
            StaleCheck::Stale(reason) => ("stale", Some(reason)),
            StaleCheck::ReadPr => ("readPr", None),
        };
    Ok(NativeTriggerStaleCheck { kind: kind.into(), reason })
}

#[napi]
pub fn trigger_release_stale_repair(
    trigger_json: String,
    delivery_id: String,
    reason: String,
) -> Result<Option<Vec<NativeTriggerPatchOp>>> {
    Ok(lifecycle::release_stale_repair(&trigger(&trigger_json)?, &delivery_id, &reason)
        .map(patch_out))
}

#[napi(object)]
pub struct NativeTriggerTermination {
    pub patch: Vec<NativeTriggerPatchOp>,
    /// `trigger-expired` or `trigger-disarmed`.
    pub emit: String,
}

#[napi]
pub fn trigger_terminate(
    trigger_json: String,
    status: String,
    reason: String,
    outcome: Option<String>,
) -> Result<NativeTriggerTermination> {
    let (patch, emit) =
        lifecycle::terminate(&trigger(&trigger_json)?, &status, &reason, outcome.as_deref());
    Ok(NativeTriggerTermination { patch: patch_out(patch), emit: emit.into() })
}

#[napi(object)]
pub struct NativeTriggerRecheck {
    pub id: String,
    pub next_tick_at: String,
}

/// After a monitored PR merged: sibling monitors to re-check soon.
#[napi]
pub fn trigger_settled_rechecks(
    trigger_json: String,
    merged: bool,
    all_json: Vec<String>,
    now: f64,
) -> Result<Vec<NativeTriggerRecheck>> {
    Ok(lifecycle::settled_rechecks(&trigger(&trigger_json)?, merged, &triggers(&all_json)?, now)
        .into_iter()
        .map(|(id, next_tick_at)| NativeTriggerRecheck { id, next_tick_at })
        .collect())
}

/// `<prefix>:<triggerId>:<first 16 hex of sha256(key)>`.
#[napi]
pub fn trigger_receipt_id(prefix: String, trigger_id: String, key: String) -> String {
    lifecycle::receipt_id(&prefix, &trigger_id, &key)
}

#[napi(object)]
pub struct NativeTriggerStatusChange {
    pub patch: Vec<NativeTriggerPatchOp>,
    pub arm: bool,
    pub emit: String,
    pub error: Option<String>,
}

/// Pause / resume / stop a watch; throws `Invalid time value` where the old
/// code threw its `RangeError`.
#[napi]
pub fn trigger_set_status(
    trigger_json: String,
    target: String,
    now: f64,
) -> Result<NativeTriggerStatusChange> {
    let change = lifecycle::set_status(&trigger(&trigger_json)?, &target, now).map_err(invalid)?;
    Ok(NativeTriggerStatusChange {
        patch: patch_out(change.patch),
        arm: change.arm,
        emit: change.emit.into(),
        error: change.error.map(str::to_owned),
    })
}

#[napi(object)]
pub struct NativeTriggerRemoval {
    pub patch: Vec<NativeTriggerPatchOp>,
    /// Keep the row (a fix is in flight).
    pub keep: bool,
}

#[napi]
pub fn trigger_remove(trigger_json: String) -> Result<NativeTriggerRemoval> {
    let (patch, keep) = lifecycle::remove(&trigger(&trigger_json)?);
    Ok(NativeTriggerRemoval { patch: patch_out(patch), keep })
}

#[napi(object)]
pub struct NativeTriggerActionRoute {
    pub owner_check: bool,
    pub error: Option<String>,
    pub durable: bool,
}

#[napi]
pub fn trigger_action_route(
    trigger_json: String,
    has_durable_admission: bool,
) -> Result<NativeTriggerActionRoute> {
    let route = lifecycle::action_route(&trigger(&trigger_json)?, has_durable_admission);
    Ok(NativeTriggerActionRoute {
        owner_check: route.owner_check,
        error: route.error.map(str::to_owned),
        durable: route.durable,
    })
}

fn body(json: &str) -> Result<serde_json::Value> {
    serde_json::from_str(json).map_err(|error| invalid(format!("Invalid request JSON: {error}")))
}

/// The create request's validation error, or null when valid.
#[napi]
pub fn validate_create_trigger_body_json(body_json: String) -> Result<Option<String>> {
    Ok(create::validate_create_trigger_body(&body(&body_json)?))
}

/// JSON text of the trigger a validated request builds (random id);
/// throws `Invalid time value` where the old code threw its `RangeError`.
#[napi]
pub fn build_trigger_from_create_request_json(
    workspace_id: String,
    body_json: String,
    now: f64,
) -> Result<String> {
    let uuid = lifecycle::random_uuid();
    create::build_trigger(&workspace_id, &body(&body_json)?, now, &uuid).map_err(invalid)
}

#[napi(object)]
pub struct NativeTriggerMonitorReuse {
    pub index: u32,
    pub error: Option<String>,
    pub update: Option<Vec<NativeTriggerPatchOp>>,
    pub upgrade: bool,
}

/// The chat's live CI monitor for the candidate's PR, and what reusing it changes.
#[napi]
pub fn plan_trigger_monitor_reuse(
    candidate_json: String,
    existing_json: Vec<String>,
    now: f64,
    watch: bool,
) -> Result<Option<NativeTriggerMonitorReuse>> {
    Ok(create::plan_monitor_reuse(
        &trigger(&candidate_json)?,
        &triggers(&existing_json)?,
        now,
        watch,
    )
    .map(|reuse| NativeTriggerMonitorReuse {
        index: reuse.index as u32,
        error: reuse.error.map(str::to_owned),
        update: reuse.update.map(patch_out),
        upgrade: reuse.upgrade,
    }))
}
