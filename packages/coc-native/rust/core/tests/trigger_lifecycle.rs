//! Replays `fixtures/trigger_lifecycle/golden.json` (what coc's TypeScript
//! trigger manager, PR watch operations, trigger creation and action
//! executor did) against `triggers::lifecycle` and `triggers::create`.
//! Patches are applied with JavaScript assignment semantics to an
//! order-keeping JSON value, so every persisted trigger is compared as the
//! exact text the old code wrote.

use coc_native_core::transcripts::json::Json;
use coc_native_core::triggers::create::{
    build_trigger, plan_monitor_reuse, validate_create_trigger_body,
};
use coc_native_core::triggers::lifecycle::{
    action_route, begin_delivery, claim_writer, complete_action, delivery_admitted,
    delivery_failed, is_trigger_expired, receipt_id, release_stale_repair, remove, set_status,
    settle_cut_off, settled_rechecks, stale_repair_check, terminate, ClaimExpectation,
    DeliveryStart, Patch, PrHead, StaleCheck, Trigger, TriggerEvent,
};
use serde_json::Value;

const GOLDEN: &str = include_str!("fixtures/trigger_lifecycle/golden.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn cases<'a>(golden: &'a Value, section: &str) -> &'a [Value] {
    let list = golden[section].as_array().unwrap();
    assert!(!list.is_empty(), "{section} has cases");
    list
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn opt(value: &Value) -> Option<&str> {
    value.as_str()
}

fn parse(json: &str) -> Trigger {
    Trigger::parse(json).unwrap()
}

/// Apply `patch` to the trigger JSON with JavaScript assignment semantics.
fn apply(json: &str, patch: &Patch) -> String {
    let mut value = Json::parse(json).unwrap();
    for op in patch {
        let mut target = &mut value;
        for key in &op.path[..op.path.len() - 1] {
            let Json::Obj(entries) = target else { panic!("object at {key}") };
            target = &mut entries.iter_mut().find(|(k, _)| k == key).unwrap().1;
        }
        let Json::Obj(entries) = target else { panic!("object target") };
        let key = op.path[op.path.len() - 1];
        let position = entries.iter().position(|(k, _)| k == key);
        match (&op.value, position) {
            (Some(value), Some(index)) => entries[index].1 = Json::parse(value).unwrap(),
            (Some(value), None) => entries.push((key.to_owned(), Json::parse(value).unwrap())),
            // `undefined`: JSON.stringify drops the key.
            (None, Some(index)) => {
                entries.remove(index);
            }
            (None, None) => {}
        }
    }
    value.stringify()
}

/// The recorded log without timer registrations, as (op, trigger/id) pairs.
fn ops(log: &Value) -> Vec<(String, String)> {
    log.as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["op"] != "arm")
        .map(|entry| {
            let op = text(&entry["op"]).to_owned();
            let detail = match op.as_str() {
                "update" | "insert" | "execute" => text(&entry["trigger"]).to_owned(),
                "emit" => format!("{} {}", text(&entry["type"]), text(&entry["trigger"])),
                _ => entry.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
            };
            (op, detail)
        })
        .collect()
}

fn op(name: &str, detail: impl Into<String>) -> (String, String) {
    (name.to_owned(), detail.into())
}

/// The trigger as the store hands it back (its column order).
fn stored(json: &str) -> String {
    let value = Json::parse(json).unwrap();
    let mut out = Vec::new();
    for key in [
        "id",
        "workspaceId",
        "processId",
        "status",
        "event",
        "action",
        "inFlight",
        "createdAt",
        "expiresAt",
        "lastTickAt",
        "nextTickAt",
        "revision",
    ] {
        out.push((key.to_owned(), value.get(key).cloned().unwrap_or(Json::Null)));
    }
    for key in ["binding", "outcome", "outcomeReason", "delivery"] {
        if let Some(found) = value.get(key).filter(|v| !matches!(v, Json::Null | Json::Bool(false)))
        {
            if !matches!(found, Json::Str(s) if s.is_empty()) {
                out.push((key.to_owned(), found.clone()));
            }
        }
    }
    Json::Obj(out).stringify()
}

#[test]
fn expiry() {
    let golden = golden();
    for case in cases(&golden, "expired") {
        let now = case["now"].as_f64().unwrap();
        assert_eq!(
            is_trigger_expired(opt(&case["expiresAt"]), now),
            case["expired"].as_bool().unwrap(),
            "{case}"
        );
    }
}

#[test]
fn validation_and_build() {
    let golden = golden();
    for case in cases(&golden, "validate") {
        assert_eq!(
            validate_create_trigger_body(&case["body"]).as_deref(),
            opt(&case["error"]),
            "{case}"
        );
    }
    for case in cases(&golden, "build") {
        let now = case["now"].as_f64().unwrap();
        let built = build_trigger(
            text(&case["workspaceId"]),
            &case["body"],
            now,
            "00000000-0000-4000-8000-000000000001",
        );
        match case.get("error") {
            Some(error) => {
                assert_eq!(format!("RangeError: {}", built.unwrap_err()), text(error), "{case}")
            }
            None => assert_eq!(built.unwrap(), text(&case["trigger"]), "{case}"),
        }
    }
}

#[test]
fn action_completion_and_release() {
    let golden = golden();
    for case in cases(&golden, "complete") {
        let seed = stored(text(&case["trigger"]));
        let expected = match (text(&case["id"]) == "trigger_1")
            .then(|| {
                complete_action(
                    &parse(&seed),
                    case["success"].as_bool().unwrap(),
                    opt(&case["deliveryId"]),
                )
            })
            .flatten()
        {
            Some(patch) => {
                let next = apply(&seed, &patch);
                vec![op("update", next.clone()), op("emit", format!("trigger-updated {next}"))]
            }
            None => Vec::new(),
        };
        assert_eq!(ops(&case["log"]), expected, "{case}");
    }
    for case in cases(&golden, "release") {
        let seed = stored(text(&case["trigger"]));
        let expected = match release_stale_repair(
            &parse(&seed),
            text(&case["deliveryId"]),
            text(&case["reason"]),
        ) {
            Some(patch) => {
                let next = apply(&seed, &patch);
                vec![op("update", next.clone()), op("emit", format!("trigger-updated {next}"))]
            }
            None => Vec::new(),
        };
        assert_eq!(ops(&case["log"]), expected, "{case}");
    }
}

#[test]
fn stale_requests() {
    let golden = golden();
    for case in cases(&golden, "stale") {
        let trigger =
            (text(&case["id"]) == "trigger_1").then(|| parse(&stored(text(&case["trigger"]))));
        let read = &case["read"];
        let delivery = text(&case["deliveryId"]);
        let mut asked = false;
        let mut check = stale_repair_check(trigger.as_ref(), delivery, !read.is_null(), None);
        if check == StaleCheck::ReadPr {
            asked = true;
            check = if read == "throw" {
                StaleCheck::Current
            } else {
                let pr = PrHead {
                    pr_status: text(&read["prStatus"]).to_owned(),
                    head_sha: opt(&read["headSha"]).map(str::to_owned),
                };
                stale_repair_check(trigger.as_ref(), delivery, true, Some(&pr))
            };
        }
        let reason = match check {
            StaleCheck::Stale(reason) => Some(reason),
            _ => None,
        };
        assert_eq!(reason.as_deref(), opt(&case["reason"]), "{case}");
        assert_eq!(asked, case["asked"].as_bool().unwrap(), "{case}");
    }
}

#[test]
fn repair_delivery() {
    let golden = golden();
    for case in cases(&golden, "deliver") {
        let current = text(&case["trigger"]).to_owned();
        let now = case["now"].as_f64().unwrap();
        let fails = case["execute"] == "throw";
        let mut expected = Vec::new();
        let mut error = None;
        match begin_delivery(&parse(&current), now) {
            DeliveryStart::Skip => {}
            DeliveryStart::Exhausted(patch) => {
                let next = apply(&current, &patch);
                expected.push(op("update", next.clone()));
                expected.push(op("emit", format!("trigger-updated {next}")));
            }
            DeliveryStart::Attempt(patch) => {
                let next = apply(&current, &patch);
                expected.push(op("update", next.clone()));
                expected.push(op("execute", next.clone()));
                let trigger = parse(&next);
                let receipt = trigger.event.repair_delivery.clone().unwrap();
                if fails {
                    if let Some(patch) =
                        delivery_failed(&trigger, &receipt.id, receipt.attempts, now)
                    {
                        let failed = apply(&next, &patch);
                        expected.push(op("update", failed.clone()));
                        expected.push(op("emit", format!("trigger-updated {failed}")));
                    }
                    if case["manual"].as_bool().unwrap() {
                        error = Some("No permission");
                    }
                } else if let Some((patch, disarm)) = delivery_admitted(&trigger, &receipt.id) {
                    if disarm {
                        expected.push(op("cancel", "trigger:trigger_1"));
                    }
                    expected.push(op("update", apply(&next, &patch)));
                }
            }
        }
        assert_eq!(ops(&case["log"]), expected, "{case}");
        assert_eq!(opt(&case["error"]), error, "{case}");
    }
}

#[test]
fn terminal_stops_and_settled_rechecks() {
    let golden = golden();
    for case in cases(&golden, "terminate") {
        let current = text(&case["trigger"]);
        let (patch, emit) = terminate(
            &parse(current),
            text(&case["status"]),
            text(&case["reason"]),
            opt(&case["outcome"]),
        );
        let next = apply(current, &patch);
        let expected = vec![
            op("cancel", "trigger:trigger_1"),
            op("update", next.clone()),
            op("emit", format!("{emit} {next}")),
        ];
        assert_eq!(ops(&case["log"]), expected, "{case}");
    }
    for case in cases(&golden, "settled") {
        let all: Vec<String> =
            case["all"].as_array().unwrap().iter().map(|t| text(t).to_owned()).collect();
        let parsed: Vec<Trigger> = all.iter().map(|t| parse(t)).collect();
        let merged = case["settled"]["status"] == "merged";
        let rechecks = settled_rechecks(
            &parse(text(&case["trigger"])),
            merged,
            &parsed,
            case["now"].as_f64().unwrap(),
        );
        let updates: Vec<(String, String)> =
            ops(&case["log"]).into_iter().filter(|(name, _)| name == "update").collect();
        let expected: Vec<(String, String)> = rechecks
            .iter()
            .map(|(id, at)| {
                let json = &all[parsed.iter().position(|t| &t.id == id).unwrap()];
                let next_tick = serde_json::to_string(at).unwrap();
                let patch = vec![coc_native_core::triggers::lifecycle::PatchOp {
                    path: vec!["nextTickAt"],
                    value: Some(next_tick),
                }];
                op("update", apply(json, &patch))
            })
            .collect();
        assert_eq!(updates, expected, "{case}");
    }
}

#[test]
fn receipt_ids() {
    let golden = golden();
    for case in cases(&golden, "receipts") {
        let (id, key) = (text(&case["triggerId"]), text(&case["key"]));
        assert_eq!(receipt_id("pr-repair-notice", id, key), text(&case["notice"]));
        assert_eq!(receipt_id("pr-conflict-steer", id, key), text(&case["steer"]));
    }
}

#[test]
fn watch_operations() {
    let golden = golden();
    for case in cases(&golden, "setStatus") {
        let seed = stored(text(&case["trigger"]));
        let change =
            set_status(&parse(&seed), text(&case["target"]), case["now"].as_f64().unwrap())
                .unwrap();
        let next = apply(&seed, &change.patch);
        let mut expected = Vec::new();
        if change.arm {
            expected.push(op("update", next.clone()));
            expected.push(op("managerArm", "trigger_1"));
        } else {
            expected.push(op("managerDisarm", "trigger_1"));
            expected.push(op("update", next.clone()));
        }
        expected.push(op("emit", format!("{} {next}", change.emit)));
        assert_eq!(ops(&case["log"]), expected, "{case}");
        assert_eq!(change.error, opt(&case["error"]), "{case}");
    }
    for case in cases(&golden, "remove") {
        let seed = stored(text(&case["trigger"]));
        let (patch, keep) = remove(&parse(&seed));
        let next = apply(&seed, &patch);
        let write = if keep { op("update", next.clone()) } else { op("delete", "trigger_1") };
        let expected = vec![
            op("managerDisarm", "trigger_1"),
            write,
            op("emit", format!("trigger-disarmed {next}")),
        ];
        assert_eq!(ops(&case["log"]), expected, "{case}");
    }
}

#[test]
fn monitor_reuse() {
    let golden = golden();
    for case in cases(&golden, "reuse") {
        let existing: Vec<String> =
            case["existing"].as_array().unwrap().iter().map(|t| text(t).to_owned()).collect();
        let parsed: Vec<Trigger> = existing.iter().map(|t| parse(t)).collect();
        let candidate = text(&case["candidate"]);
        let plan = case["reuse"]
            .as_bool()
            .unwrap()
            .then(|| {
                plan_monitor_reuse(
                    &parse(candidate),
                    &parsed,
                    case["now"].as_f64().unwrap(),
                    case["watch"].as_bool().unwrap(),
                )
            })
            .flatten();
        let log = ops(&case["log"]);
        match plan {
            None => {
                assert!(case["error"].is_null(), "{case}");
                assert_eq!(log[0].0, "insert", "{case}");
                assert_eq!(text(&case["returned"]), parse(candidate).id, "{case}");
            }
            Some(reuse) if reuse.error.is_some() => {
                assert_eq!(reuse.error, opt(&case["error"]), "{case}");
                assert!(log.is_empty(), "{case}");
            }
            Some(reuse) => {
                assert_eq!(text(&case["returned"]), parsed[reuse.index].id, "{case}");
                let expected = match reuse.update {
                    Some(patch) => {
                        let next = apply(&existing[reuse.index], &patch);
                        vec![
                            op("update", next.clone()),
                            op("managerArm", parsed[reuse.index].id.clone()),
                            op("emit", format!("trigger-updated {next}")),
                        ]
                    }
                    None => Vec::new(),
                };
                assert_eq!(log, expected, "{case}");
            }
        }
    }
}

#[test]
fn writer_claims() {
    let golden = golden();
    for case in cases(&golden, "claims") {
        let all: Vec<Trigger> =
            case["all"].as_array().unwrap().iter().map(|t| parse(text(t))).collect();
        let latest = case["latest"].as_str().map(parse);
        let expected = ClaimExpectation {
            status: opt(&case["expected"]["status"]).unwrap_or_default().to_owned(),
            revision: case["expected"]["revision"].as_f64().unwrap_or_default(),
            last_tick_at: opt(&case["expected"]["lastTickAt"]).map(str::to_owned),
        };
        let event: TriggerEvent = serde_json::from_str(text(&case["outcomeEvent"])).unwrap();
        let result = claim_writer(
            text(&case["id"]),
            latest.as_ref(),
            &expected,
            &event,
            opt(&case["repairKind"]),
            &all,
        );
        assert_eq!(result.is_ok(), case["claimed"].as_bool().unwrap(), "{case}");
        if let Err(blocker) = result {
            assert_eq!(Some(blocker), opt(&case["blocker"]), "{case}");
        }
    }
}

#[test]
fn action_routes() {
    let golden = golden();
    for case in cases(&golden, "queue") {
        let trigger = parse(text(&case["trigger"]));
        let route = action_route(&trigger, case["durable"].as_bool().unwrap());
        let mut calls = Vec::new();
        let error = (|| {
            if route.owner_check {
                calls.push("resolveWorkspaceId");
                if opt(&case["owner"]) != Some(trigger.workspace_id.as_str()) {
                    return Some("PR repair owner workspace is missing or changed");
                }
                calls.push("validatePrOwner");
                if case["validateFails"].as_bool().unwrap() {
                    return Some("not the owner");
                }
            }
            if let Some(error) = route.error {
                return Some(error);
            }
            if route.durable {
                calls.push("durable");
            } else {
                calls.extend(["resolveWorkspaceId", "enqueue"]);
            }
            None
        })();
        let recorded: Vec<&str> = case["calls"].as_array().unwrap().iter().map(text).collect();
        assert_eq!(recorded, calls, "{case}");
        assert_eq!(opt(&case["error"]), error, "{case}");
    }
}

#[test]
fn a_restart_settles_the_fix_whose_turn_is_over() {
    let sent = |state: &str| {
        format!(
            r#"{{"id":"watch","status":"active","inFlight":true,"revision":1,"event":{{"type":"condition-monitor","monitor":"ci-failure","repairDelivery":{{"id":"fix","state":"{state}","attempts":1}}}}}}"#
        )
    };
    let settled = |state: &str, ended| {
        let json = sent(state);
        let patch = settle_cut_off(&parse(&json), ended)?;
        Some(serde_json::from_str::<Value>(&apply(&json, &patch)).unwrap())
    };
    let done = settled("admitted", Some(true)).unwrap();
    assert_eq!(done["inFlight"], false);
    assert!(text(&done["event"]["repairStatus"]).starts_with("Repair completed"));
    let failed = settled("pending", Some(false)).unwrap();
    assert!(text(&failed["event"]["repairStatus"]).starts_with("Repair failed"));
    let lost = settled("admitted", None).unwrap();
    assert_eq!(lost["event"]["repairDelivery"]["state"], "blocked");
    // Not sent yet, or given up already.
    assert_eq!(settled("pending", None), None);
    assert_eq!(settled("blocked", None), None);
}
