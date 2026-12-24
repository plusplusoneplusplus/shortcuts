//! Replays `fixtures/queue_domain/golden.json`: what forge's pre-port
//! TypeScript queue and task-group stores answered, and the rows they left,
//! for each scenario in `fixtures/queue_domain/scenarios.cjs`.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::{Database, Parameters, Result, Value};
use coc_native_core::store::task_group::{self, ChildLink, GroupFilter};
use coc_native_core::store::{queue, queue_domain, schema, task_group_domain};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::Value as Json;

const GOLDEN: &str = include_str!("fixtures/queue_domain/golden.json");

#[derive(Deserialize)]
struct Scenario {
    name: String,
    ops: Vec<Op>,
    results: Vec<Expected>,
    tables: serde_json::Map<String, Json>,
}

#[derive(Deserialize)]
struct Op {
    store: String,
    method: Option<String>,
    args: Option<String>,
    sql: Option<String>,
    params: Option<Vec<Json>>,
}

#[derive(Deserialize)]
struct Expected {
    json: Option<String>,
    error: Option<String>,
}

const UNDEFINED: &str = "\"<undefined>\"";

fn number(raw: &RawValue) -> Option<f64> {
    raw.get().parse::<f64>().ok()
}

fn string(raw: &RawValue) -> Option<String> {
    serde_json::from_str::<Option<String>>(raw.get()).unwrap()
}

fn strings(raw: Option<&RawValue>) -> Vec<String> {
    raw.and_then(|raw| serde_json::from_str::<Option<Vec<String>>>(raw.get()).unwrap())
        .unwrap_or_default()
}

fn optional(args: &[Box<RawValue>], index: usize) -> Option<&RawValue> {
    args.get(index).map(AsRef::as_ref).filter(|raw| raw.get() != "null")
}

fn arg(args: &[Box<RawValue>], index: usize) -> &RawValue {
    &args[index]
}

fn bind(value: &Json) -> Value {
    match value {
        Json::Null => Value::Null,
        Json::String(text) => Value::Text(text.clone()),
        Json::Number(number) => {
            let n = number.as_f64().unwrap();
            if n.fract() == 0.0 {
                Value::Integer(n as i64)
            } else {
                Value::Real(n)
            }
        }
        other => panic!("unexpected SQL parameter {other}"),
    }
}

fn option_json(value: Option<String>) -> String {
    value.unwrap_or_else(|| UNDEFINED.to_owned())
}

fn type_option(raw: Option<&RawValue>) -> Option<String> {
    raw.and_then(|raw| serde_json::from_str::<Json>(raw.get()).ok())
        .and_then(|options| options.get("type").and_then(Json::as_str).map(str::to_owned))
}

fn run_queue(database: &Database, method: &str, args: &[Box<RawValue>]) -> Result<String> {
    let text = |index: usize| string(arg(args, index)).unwrap();
    let position = |index: usize| optional(args, index).and_then(number);
    match method {
        "upsertQueueTask" => {
            queue_domain::upsert_queue_task_json(database, arg(args, 0).get(), position(1))?;
            Ok(UNDEFINED.to_owned())
        }
        "upsertQueueItem" => {
            queue_domain::upsert_queue_item_json(
                database,
                arg(args, 0).get(),
                &text(1),
                position(2),
            )?;
            Ok(UNDEFINED.to_owned())
        }
        "removeQueueTask" => {
            queue::remove_queue_task(database, &text(0))?;
            Ok(UNDEFINED.to_owned())
        }
        "getQueueTasks" | "getQueueItems" => {
            let repo = optional(args, 0).and_then(string);
            let statuses = strings(optional(args, 1));
            if method == "getQueueTasks" {
                queue_domain::get_queue_tasks_json(database, repo.as_deref(), &statuses)
            } else {
                queue_domain::get_queue_items_json(database, repo.as_deref(), &statuses)
            }
        }
        "clearQueueTasks" => {
            queue::clear_queue_tasks(database, optional(args, 0).and_then(string).as_deref())?;
            Ok(UNDEFINED.to_owned())
        }
        "getQueueRepoState" => {
            Ok(option_json(queue_domain::get_queue_repo_state_json(database, &text(0))?))
        }
        "getAllQueueRepoStates" => queue_domain::get_all_queue_repo_states_json(database),
        "setQueueRepoState" => {
            let paused = arg(args, 1).get() == "true";
            let reason = args.get(2).map(|raw| raw.get().to_owned());
            queue::set_queue_repo_state(database, &text(0), paused, reason.as_deref())?;
            Ok(UNDEFINED.to_owned())
        }
        "setQueueControlState" => {
            let state: Json = serde_json::from_str(arg(args, 1).get()).unwrap();
            let num = |key: &str| state.get(key).map_or(Value::Null, bind);
            let flag = |key: &str| state.get(key).and_then(Json::as_bool).unwrap_or(false);
            let control = queue::QueueControlState {
                queue_paused: flag("queuePaused"),
                queue_paused_until: num("queuePausedUntil"),
                autopilot_paused: flag("autopilotPaused"),
                autopilot_paused_until: num("autopilotPausedUntil"),
                task_delay_minutes: num("taskDelayMinutes"),
                autopilot_task_delay_minutes: num("autopilotTaskDelayMinutes"),
            };
            queue::set_queue_control_state(database, &text(0), &control)?;
            Ok(UNDEFINED.to_owned())
        }
        "setRepoGateState" => {
            let gate = optional(args, 1).map(|raw| raw.get().to_owned());
            queue::set_repo_gate_state(database, &text(0), gate.as_deref())?;
            Ok(UNDEFINED.to_owned())
        }
        "removeQueueRepoState" => {
            queue::remove_queue_repo_state(database, &text(0))?;
            Ok(UNDEFINED.to_owned())
        }
        other => panic!("unknown queue op {other}"),
    }
}

fn run_groups(database: &Database, method: &str, args: &[Box<RawValue>]) -> Result<String> {
    let text = |index: usize| string(arg(args, index)).unwrap();
    match method {
        "upsertGroup" => {
            Ok(option_json(task_group_domain::upsert_group_json(database, arg(args, 0).get())?))
        }
        "updateGroup" => Ok(option_json(task_group_domain::update_group_json(
            database,
            &text(0),
            &text(1),
            arg(args, 2).get(),
        )?)),
        "getGroup" => {
            Ok(option_json(task_group_domain::get_group_json(database, &text(0), &text(1))?))
        }
        "findGroupAnywhere" => Ok(option_json(task_group_domain::find_group_anywhere_json(
            database,
            &text(0),
            type_option(optional(args, 1)).as_deref(),
        )?)),
        "listGroups" => {
            let options: Json = optional(args, 1)
                .map(|raw| serde_json::from_str(raw.get()).unwrap())
                .unwrap_or(Json::Null);
            let statuses = match options.get("status") {
                None => Vec::new(),
                Some(Json::Array(items)) => {
                    items.iter().map(|s| s.as_str().unwrap().to_owned()).collect()
                }
                Some(one) => vec![one.as_str().unwrap().to_owned()],
            };
            let filter = GroupFilter {
                group_type: options.get("type").and_then(Json::as_str).map(str::to_owned),
                statuses,
                include_hidden: options.get("includeHidden") == Some(&Json::Bool(true)),
            };
            task_group_domain::list_groups_json(database, &text(0), &filter)
        }
        "linkChild" => {
            let link: Json = serde_json::from_str(arg(args, 2).get()).unwrap();
            let field = |key: &str| link.get(key).and_then(Json::as_str).map(str::to_owned);
            let link = ChildLink {
                role: field("role").unwrap(),
                task_id: field("taskId"),
                process_id: field("processId"),
                item_key: field("itemKey"),
                member_index: link.get("memberIndex").and_then(Json::as_i64),
                linked_at: field("linkedAt").unwrap_or_else(task_group_domain::now_iso),
            };
            task_group::link_child(database, &text(0), &text(1), &link)?;
            Ok(UNDEFINED.to_owned())
        }
        "getChildren" => task_group_domain::get_children_json(database, &text(0), &text(1)),
        "unlinkChild" => {
            Ok(task_group::unlink_child(database, &text(0), &text(1), &text(2))?.to_string())
        }
        "findMembership" => Ok(option_json(task_group_domain::find_membership_json(
            database,
            &text(0),
            &text(1),
            type_option(optional(args, 2)).as_deref(),
        )?)),
        "listMembershipsByProcess" => {
            // forge built a Map, the last link of a process winning in place.
            let pairs = task_group::list_memberships(
                database,
                &text(0),
                type_option(optional(args, 1)).as_deref(),
            )?;
            let mut map: Vec<(String, String)> = Vec::new();
            for (process, group) in pairs {
                match map.iter_mut().find(|(p, _)| *p == process) {
                    Some(entry) => entry.1 = group,
                    None => map.push((process, group)),
                }
            }
            Ok(serde_json::to_string(&map).unwrap())
        }
        "removeGroup" => Ok(task_group::remove_group(database, &text(0), &text(1))?.to_string()),
        other => panic!("unknown group op {other}"),
    }
}

fn run(database: &Database, op: &Op) -> Result<String> {
    if op.store == "sql" {
        let params = op.params.as_ref().unwrap().iter().map(bind).collect();
        database.prepare(op.sql.as_ref().unwrap().as_str()).run(&Parameters::Positional(params))?;
        return Ok("null".to_owned());
    }
    let args: Vec<Box<RawValue>> = serde_json::from_str(op.args.as_ref().unwrap()).unwrap();
    let method = op.method.as_deref().unwrap();
    if op.store == "queue" {
        run_queue(database, method, &args)
    } else {
        run_groups(database, method, &args)
    }
}

fn column_json(value: &Value) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(n) => Json::from(*n as f64),
        Value::Real(n) => Json::from(*n),
        Value::Text(text) => Json::String(text.clone()),
        Value::Blob(_) => panic!("unexpected blob"),
    }
}

/// Numbers compared as JavaScript sees them: one `f64`.
fn normalize(value: Json) -> Json {
    match value {
        Json::Number(n) => Json::from(chat_database::read_back(n.as_f64().unwrap())),
        Json::Array(items) => Json::Array(items.into_iter().map(normalize).collect()),
        Json::Object(map) => {
            Json::Object(map.into_iter().map(|(k, v)| (k, normalize(v))).collect())
        }
        other => other,
    }
}

/// serde_json refuses lone surrogate escapes, which JavaScript writes and
/// reads; every surrogate escape becomes U+FFFD on both sides.
fn mask_surrogates(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    let mut rest = json;
    while let Some(at) = rest.find("\\u") {
        out.push_str(&rest[..at]);
        let escape = rest.get(at..at + 6).unwrap_or(&rest[at..]);
        let is_surrogate = escape.len() == 6
            && u16::from_str_radix(&escape[2..], 16)
                .is_ok_and(|unit| (0xd800..0xe000).contains(&unit));
        out.push_str(if is_surrogate { "\\ufffd" } else { escape });
        rest = &rest[at + escape.len()..];
    }
    out.push_str(rest);
    out
}

const TABLES: [(&str, &str); 4] = [
    ("queue_tasks", "SELECT * FROM queue_tasks ORDER BY id"),
    ("queue_repo_state", "SELECT * FROM queue_repo_state ORDER BY repo_id"),
    ("task_groups", "SELECT * FROM task_groups ORDER BY workspace_id, group_id"),
    ("task_group_members", "SELECT * FROM task_group_members ORDER BY id"),
];

#[test]
fn replays_pre_port_queue_and_task_group_golden() {
    let scenarios: Vec<Scenario> = serde_json::from_str(GOLDEN).unwrap();
    assert!(scenarios.len() >= 14);
    let mut checked = 0;
    for scenario in &scenarios {
        // Its rows hold texts and fractions in whole-number columns, which
        // Postgres doesn't store.
        if chat_database::is_postgres() && scenario.name.ends_with("invalid marker durations throw")
        {
            continue;
        }
        let database = chat_database::open();
        schema::initialize(&database).unwrap();
        for (index, (op, expected)) in scenario.ops.iter().zip(&scenario.results).enumerate() {
            let context = format!("{} op {index} ({:?} {:?})", scenario.name, op.method, op.args);
            match (run(&database, op), expected) {
                (Ok(actual), Expected { json: Some(json), .. }) => {
                    let actual = mask_surrogates(&actual);
                    let json = &mask_surrogates(json);
                    let actual: Json = serde_json::from_str(&actual)
                        .unwrap_or_else(|error| panic!("{context}: bad JSON {actual}: {error}"));
                    let wanted: Json = serde_json::from_str(json).unwrap();
                    assert_eq!(normalize(actual), normalize(wanted), "{context}");
                }
                (Err(error), Expected { error: Some(message), .. }) => {
                    if message.starts_with("Invalid persisted") {
                        assert_eq!(&error.to_string(), message, "{context}");
                    }
                }
                (actual, _) => panic!(
                    "{context}: got {actual:?}, want {:?}/{:?}",
                    expected.json, expected.error
                ),
            }
            checked += 1;
        }
        for (table, sql) in TABLES {
            let rows = database.prepare(sql).all(&Parameters::None).unwrap();
            let actual: Vec<Json> = rows
                .iter()
                .map(|row| {
                    Json::Object(row.iter().map(|(k, v)| (k.clone(), column_json(v))).collect())
                })
                .collect();
            let wanted = normalize(scenario.tables[table].clone());
            assert_eq!(Json::Array(actual), wanted, "{}: table {table}", scenario.name);
        }
    }
    assert!(checked >= if chat_database::is_postgres() { 150 } else { 200 });
}
