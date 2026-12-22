//! `cron` (create, cancel and list the chat's recurring follow-ups) and
//! `scheduleWakeup` (one delayed follow-up).
//!
//! Host: `cron.workspaceId()`, `cron.insert(cron)`, `cron.arm(cron)`,
//! `cron.disarm(cronId)`, `cron.get(cronId)`, `cron.update(cron)`,
//! `cron.ofChat()`, `cron.changed({ type, cron })` (best effort),
//! `wakeup.enqueue({ processId, prompt, delayMs, wakeupId, model, workspaceId })`.
//! `ctx` carries `processId`, `nowMs` and the limits below.

use std::sync::LazyLock;

use regex::Regex;

use super::{error_result, iso, now_ms, random_id, trimmed, Host, ToolError, ToolResult};
use crate::devtunnel::js::{number_string, round, string_to_number};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

const MIN_CRON_INTERVAL_MS: f64 = 10_000.0;
const MIN_WAKEUP_DELAY_MS: f64 = 1_000.0;
const DEFAULT_CRON_TTL_MS: f64 = 3.0 * 24.0 * 60.0 * 60.0 * 1000.0;

/// A duration in milliseconds: `"30s"`, `"5m"`, `"2h"`, `"1d"`, `"1.5h"`, or a
/// number of milliseconds.
pub fn parse_duration(input: &Js) -> Result<f64, ToolError> {
    static DURATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"^([0-9]+(?:\.[0-9]+)?)[\s\x{FEFF}]*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|ms|milliseconds?)$",
        )
        .expect("valid regex")
    });
    if let Js::Num(ms) = input {
        return Ok(round(*ms));
    }
    let text = input.js_string();
    let lower = js_trim(&text).to_lowercase();
    let Some(parts) = DURATION.captures(&lower) else {
        let ms = string_to_number(&lower);
        if ms > 0.0 {
            return Ok(round(ms));
        }
        return Err(ToolError::new(format!(
            "Invalid duration: \"{text}\". Use formats like \"30s\", \"5m\", \"2h\", \"1d\" or a number of milliseconds."
        )));
    };
    let value = string_to_number(&parts[1]);
    let unit = &parts[2];
    // Multiplied step by step, as the TypeScript did, so fractions round alike.
    let ms = if unit == "ms" || unit.starts_with("milli") {
        value
    } else if unit.starts_with('s') {
        value * 1000.0
    } else if unit.starts_with('m') {
        value * 60.0 * 1000.0
    } else if unit.starts_with('h') {
        value * 60.0 * 60.0 * 1000.0
    } else {
        value * 24.0 * 60.0 * 60.0 * 1000.0
    };
    Ok(round(ms))
}

pub(super) async fn cron(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    match &args.prop("action") {
        Js::Str(action) if action == "create" => create(args, ctx, host).await,
        Js::Str(action) if action == "cancel" => cancel(args, ctx, host).await,
        Js::Str(action) if action == "list" => list(args, host).await,
        action => Ok(error_result(format!(
            "Unknown cron action: '{}'. Valid actions: create, cancel, list.",
            action.js_string()
        ))),
    }
}

fn changed(kind: &str, cron: &Js) -> Vec<Js> {
    vec![Js::obj(vec![("type", Js::str(kind)), ("cron", cron.clone())])]
}

async fn create(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let interval = args.prop("interval");
    if trimmed(&args.prop("description")).is_empty()
        || matches!(interval, Js::Undef)
        || trimmed(&args.prop("prompt")).is_empty()
    {
        return Ok(error_result(
            "action \"create\" requires `description`, `interval`, and `prompt`.",
        ));
    }
    let interval_ms = match parse_duration(&interval) {
        Ok(ms) => ms,
        Err(err) => return Ok(err.into_result()),
    };
    if interval_ms < MIN_CRON_INTERVAL_MS {
        return Ok(error_result(format!(
            "Minimum cron interval is {} seconds. Got {}s.",
            number_string(MIN_CRON_INTERVAL_MS / 1000.0),
            number_string(interval_ms / 1000.0)
        )));
    }
    let ttl = args.prop("ttl");
    let ttl_ms = if ttl.truthy() {
        match parse_duration(&ttl) {
            Ok(ms) => ms,
            Err(err) => return Ok(error_result(format!("Invalid TTL: {}", err.message))),
        }
    } else {
        DEFAULT_CRON_TTL_MS
    };

    let workspace_id = host.call("cron.workspaceId", vec![]).await?;
    let now = now_ms(ctx);
    let model = args.prop("model");
    let cron = Js::obj(vec![
        ("id", Js::Str(random_id("cron_", 12))),
        ("processId", ctx.prop("processId")),
        ("description", args.prop("description")),
        ("intervalMs", Js::Num(interval_ms)),
        ("status", Js::str("active")),
        ("createdAt", Js::Str(iso(now)?)),
        ("lastTickAt", Js::Null),
        ("nextTickAt", Js::Str(iso(now + interval_ms)?)),
        ("tickCount", Js::Num(0.0)),
        ("consecutiveFailures", Js::Num(0.0)),
        ("expiresAt", Js::Str(iso(now + ttl_ms)?)),
        ("pausedReason", Js::Null),
        ("prompt", args.prop("prompt")),
        ("model", if model.is_nullish() { Js::Null } else { model }),
        ("workspaceId", workspace_id),
    ]);
    if let Err(err) = host.call("cron.insert", vec![cron.clone()]).await {
        return Ok(err.into_result());
    }
    host.call("cron.arm", vec![cron.clone()]).await?;
    // A failed broadcast never fails the call.
    let _ = host.call("cron.changed", changed("cron-created", &cron)).await;
    Ok(Js::obj(vec![
        ("created", Js::Bool(true)),
        ("cronId", cron.prop("id")),
        ("description", cron.prop("description")),
        ("intervalMs", cron.prop("intervalMs")),
        ("nextTickAt", cron.prop("nextTickAt")),
        ("expiresAt", cron.prop("expiresAt")),
    ]))
}

async fn cancel(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("cronId");
    if trimmed(&id).is_empty() {
        return Ok(error_result("action \"cancel\" requires `cronId`."));
    }
    let mut cron = host.call("cron.get", vec![id.clone()]).await?;
    if !cron.truthy() {
        return Ok(error_result(format!("Cron not found: {}", id.js_string())));
    }
    if !cron.prop("processId").strict_eq(&ctx.prop("processId")) {
        return Ok(error_result(format!(
            "Cron {} belongs to a different conversation.",
            id.js_string()
        )));
    }
    let id = cron.prop("id");
    if cron.prop("status").strict_eq(&Js::str("cancelled")) {
        return Ok(Js::obj(vec![("alreadyCancelled", Js::Bool(true)), ("cronId", id)]));
    }
    host.call("cron.disarm", vec![id.clone()]).await?;
    cron.set("status", Js::str("cancelled"));
    cron.set("nextTickAt", Js::Null);
    host.call("cron.update", vec![cron.clone()]).await?;
    let _ = host.call("cron.changed", changed("cron-cancelled", &cron)).await;
    Ok(Js::obj(vec![("cancelled", Js::Bool(true)), ("cronId", id)]))
}

async fn list(args: &Js, host: &impl Host) -> ToolResult {
    const FIELDS: [&str; 9] = [
        "id",
        "description",
        "status",
        "intervalMs",
        "tickCount",
        "lastTickAt",
        "nextTickAt",
        "expiresAt",
        "pausedReason",
    ];
    let status = args.prop("status");
    let Js::Arr(crons) = host.call("cron.ofChat", vec![]).await? else {
        return Err(ToolError::new("cron.ofChat must return a list"));
    };
    let crons: Vec<Js> = crons
        .iter()
        .filter(|cron| !status.truthy() || cron.prop("status").strict_eq(&status))
        .map(|cron| Js::obj(FIELDS.iter().map(|field| (*field, cron.prop(field))).collect()))
        .collect();
    let total = Js::Num(crons.len() as f64);
    Ok(Js::obj(vec![("crons", Js::Arr(crons)), ("total", total)]))
}

pub(super) async fn schedule_wakeup(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let delay_ms = match parse_duration(&args.prop("delay")) {
        Ok(ms) => ms,
        Err(err) => return Ok(err.into_result()),
    };
    if delay_ms < MIN_WAKEUP_DELAY_MS {
        return Ok(error_result(format!(
            "Minimum wakeup delay is {} second(s). Got {}s.",
            number_string(MIN_WAKEUP_DELAY_MS / 1000.0),
            number_string(delay_ms / 1000.0)
        )));
    }
    let id = Js::Str(random_id("wakeup_", 12));
    let workspace_id = host.call("cron.workspaceId", vec![]).await?;
    let wakeup = Js::obj(vec![
        ("processId", ctx.prop("processId")),
        ("prompt", args.prop("prompt")),
        ("delayMs", Js::Num(delay_ms)),
        ("wakeupId", id.clone()),
        ("model", args.prop("model")),
        ("workspaceId", workspace_id),
    ]);
    host.call("wakeup.enqueue", vec![wakeup]).await?;
    Ok(Js::obj(vec![
        ("scheduled", Js::Bool(true)),
        ("wakeupId", id),
        ("delayMs", Js::Num(delay_ms)),
        ("firesAt", Js::Str(iso(now_ms(ctx) + delay_ms)?)),
    ]))
}
