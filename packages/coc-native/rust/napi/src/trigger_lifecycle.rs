//! N-API bindings for coc's half of the pull request watches
//! (`core::triggers::lifecycle` and `core::triggers::create`): creation,
//! status changes, the action executor's route and the check of a waiting
//! fix. Triggers cross as JSON text; state changes come back as ordered
//! patches. `src/trigger-lifecycle.ts` wraps them.

use coc_native_core::triggers::create;
use coc_native_core::triggers::lifecycle::{self, Patch, PrHead, StaleCheck, Trigger};
use napi::{Error, Result, Status};
use napi_derive::napi;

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
