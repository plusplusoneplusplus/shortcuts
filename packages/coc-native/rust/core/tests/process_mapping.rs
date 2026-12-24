//! Replays `fixtures/process_mapping/golden.json`, recorded from forge's
//! pre-port `SqliteProcessStore` (see `generate-golden.cjs`), against
//! `store::domain` and `store::process_ops`.
//!
//! Outputs are compared key by key, in order. The golden holds dates as
//! `{ "$date": ... }` after JavaScript parsed them; Rust leaves date fields as
//! stored (the TypeScript wrapper parses them), so any value is accepted
//! there, and a date key JavaScript dropped as invalid may be present. forge's
//! `sqlite-process-store-golden.test.ts` replays the same golden through the
//! wrapper, `Date`s included.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::fmt;

use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::{process_ops, prompt_history, schema};
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

/// A JSON value that keeps object key order.
#[derive(Clone, Debug, PartialEq)]
enum J {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<J>),
    Obj(Vec<(String, J)>),
}

impl<'de> Deserialize<'de> for J {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = J;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<J, E> {
                Ok(J::Null)
            }
            fn visit_bool<E>(self, v: bool) -> Result<J, E> {
                Ok(J::Bool(v))
            }
            fn visit_i64<E>(self, v: i64) -> Result<J, E> {
                Ok(J::Num(v as f64))
            }
            fn visit_u64<E>(self, v: u64) -> Result<J, E> {
                Ok(J::Num(v as f64))
            }
            fn visit_f64<E>(self, v: f64) -> Result<J, E> {
                Ok(J::Num(v))
            }
            fn visit_str<E>(self, v: &str) -> Result<J, E> {
                Ok(J::Str(v.to_owned()))
            }
            fn visit_string<E>(self, v: String) -> Result<J, E> {
                Ok(J::Str(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<J, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(J::Arr(items))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<J, A::Error> {
                let mut entries: Vec<(String, J)> = Vec::new();
                while let Some((key, value)) = map.next_entry::<String, J>()? {
                    // `JSON.parse`: a repeated key keeps its first position, takes the last value.
                    match entries.iter_mut().find(|(k, _)| *k == key) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((key, value)),
                    }
                }
                // JavaScript objects list integer-like keys first, ascending.
                let index = |key: &str| key.parse::<u32>().ok().filter(|n| n.to_string() == key);
                let (mut integers, strings): (Vec<_>, Vec<_>) =
                    entries.into_iter().partition(|(k, _)| index(k).is_some());
                integers.sort_by_key(|(k, _)| index(k));
                integers.extend(strings);
                Ok(J::Obj(integers))
            }
        }
        deserializer.deserialize_any(V)
    }
}

impl J {
    fn get(&self, key: &str) -> Option<&J> {
        match self {
            J::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn at(&self, key: &str) -> &J {
        self.get(key).unwrap_or_else(|| panic!("golden has no `{key}`"))
    }
    fn str(&self) -> &str {
        match self {
            J::Str(s) => s,
            other => panic!("not a string: {other:?}"),
        }
    }
    fn arr(&self) -> &[J] {
        match self {
            J::Arr(items) => items,
            other => panic!("not an array: {other:?}"),
        }
    }
    fn is_date(&self) -> bool {
        matches!(self, J::Obj(entries) if entries.len() == 1 && entries[0].0 == "$date")
    }
}

/// Parse JSON text; lone surrogate escapes are kept as literal text so both
/// sides compare equal without decoding them.
fn parse(text: &str) -> J {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let next = chars.next().expect("escape");
        if next == 'u' && matches!(chars.peek(), Some('d' | 'D')) {
            out.push_str("\\\\u");
        } else {
            out.push(c);
            out.push(next);
        }
    }
    serde_json::from_str(&out).unwrap_or_else(|e| panic!("{e}: {text}"))
}

/// Keys a JavaScript `Date` reviver may drop as `undefined`.
const OPTIONAL_DATES: [&str; 5] = ["endTime", "deletedAt", "pinnedAt", "lastEventAt", "timestamp"];

fn compare(path: &str, expected: &J, actual: &J) {
    if expected.is_date() {
        return;
    }
    match (expected, actual) {
        (J::Obj(want), J::Obj(got)) => {
            let mut got = got.iter().peekable();
            for (key, value) in want {
                while let Some((k, v)) = got.peek() {
                    if k == key {
                        break;
                    }
                    assert!(
                        OPTIONAL_DATES.contains(&k.as_str()) && !matches!(v, J::Obj(_) | J::Arr(_)),
                        "{path}: unexpected key `{k}` before `{key}`"
                    );
                    got.next();
                }
                let (_, v) = got.next().unwrap_or_else(|| panic!("{path}: missing `{key}`"));
                compare(&format!("{path}.{key}"), value, v);
            }
            for (k, v) in got {
                assert!(
                    OPTIONAL_DATES.contains(&k.as_str()) && !matches!(v, J::Obj(_) | J::Arr(_)),
                    "{path}: unexpected trailing key `{k}`"
                );
            }
        }
        (J::Arr(want), J::Arr(got)) => {
            assert_eq!(want.len(), got.len(), "{path}: array length");
            for (index, (w, g)) in want.iter().zip(got).enumerate() {
                compare(&format!("{path}[{index}]"), w, g);
            }
        }
        (J::Num(want), J::Num(got)) if chat_database::read_back(*want) == *got => {}
        _ => assert_eq!(expected, actual, "{path}"),
    }
}

fn golden() -> J {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/process_mapping/golden.json");
    parse(&std::fs::read_to_string(path).unwrap())
}

fn open() -> Database {
    let database = chat_database::open();
    schema::initialize(&database).unwrap();
    database
}

fn value(json: &J) -> Value {
    match json {
        J::Null => Value::Null,
        J::Num(n) if n.fract() == 0.0 => Value::Integer(*n as i64),
        J::Num(n) => Value::Real(*n),
        J::Str(s) => Value::Text(s.clone()),
        other => panic!("not a column value: {other:?}"),
    }
}

fn row_json(row: &Row) -> J {
    J::Obj(
        row.iter()
            .map(|(k, v)| {
                let j = match v {
                    Value::Null => J::Null,
                    Value::Integer(n) => J::Num(*n as f64),
                    Value::Real(n) => J::Num(*n),
                    Value::Text(s) => J::Str(s.clone()),
                    Value::Blob(_) => panic!("blob"),
                };
                (k.clone(), j)
            })
            .collect(),
    )
}

fn insert(database: &Database, table: &str, row: &J) {
    let J::Obj(entries) = row else { panic!("row") };
    let columns = entries.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>();
    let sql = format!(
        "INSERT INTO {table} ({}) VALUES ({})",
        columns.join(", "),
        vec!["?"; columns.len()].join(", ")
    );
    database
        .prepare(sql)
        .run(&Parameters::Positional(entries.iter().map(|(_, v)| value(v)).collect()))
        .unwrap();
}

fn select(database: &Database, table: &str, columns: &[&str], where_clause: &str, id: &str) -> J {
    let rows = database
        .prepare(format!("SELECT {} FROM {table} WHERE {where_clause}", columns.join(", ")))
        .all(&Parameters::Positional(vec![Value::Text(id.to_owned())]))
        .unwrap();
    J::Arr(
        rows.iter()
            .map(|row| {
                let J::Obj(entries) = row_json(row) else { unreachable!() };
                J::Obj(
                    columns
                        .iter()
                        .map(|c| entries.iter().find(|(k, _)| k == c).cloned().unwrap())
                        .collect(),
                )
            })
            .collect(),
    )
}

fn columns(row: &J) -> Vec<&str> {
    let J::Obj(entries) = row else { panic!("row") };
    entries.iter().map(|(k, _)| k.as_str()).collect()
}

/// `JSON.stringify` of a golden string, with surrogate escapes restored.
fn raw(json: &J) -> String {
    json.str().to_owned()
}

#[test]
fn process_rows_read_as_forge_mapped_them() {
    let golden = golden();
    let database = open();
    for case in golden.at("processRows").arr() {
        insert(&database, "processes", case.at("row"));
        for turn in case.at("turns").arr() {
            insert(&database, "conversation_turns", turn);
        }
    }
    for case in golden.at("processRows").arr() {
        let name = case.at("name").str();
        let id = case.at("row").at("id").str();
        let full = process_ops::get_process_json(&database, id).unwrap().unwrap();
        compare(&format!("{name} getProcess"), case.at("getProcess"), &parse(&full));
        let info = process_ops::get_process_head_json(&database, id, true).unwrap().unwrap();
        compare(&format!("{name} getProcessInfo"), case.at("getProcessInfo"), &parse(&info));
        if let J::Str(sdk) = case.at("row").get("sdk_session_id").unwrap_or(&J::Null) {
            if !sdk.is_empty() {
                let found = process_ops::get_process_by_sdk_session_id_json(&database, sdk)
                    .unwrap()
                    .unwrap();
                compare(&format!("{name} bySdk"), case.at("bySdk"), &parse(&found));
            }
        }
        let history = process_ops::get_process_history_json(&database, id, None, 1, None, false)
            .unwrap()
            .unwrap();
        let history = parse(&history);
        let expected = case.at("history");
        let mut process = history.at("process").clone();
        if let J::Obj(entries) = &mut process {
            entries.push(("conversationTurns".into(), history.at("turns").clone()));
        }
        compare(&format!("{name} history.process"), expected.at("process"), &process);
        let page = expected.at("page");
        compare(&format!("{name} history.turns"), page.at("turns"), history.at("turns"));
        assert_eq!(page.at("hasMore"), history.at("hasMore"), "{name}");
        assert_eq!(page.at("totalTurns"), history.at("totalTurns"), "{name}");
        assert_eq!(page.at("historyRevision"), history.at("historyRevision"), "{name}");
    }
    // Chats last active at the same time come in any order from Postgres.
    let sorted = |list: J| match list {
        J::Arr(mut chats) if chat_database::is_postgres() => {
            chats.sort_by_key(|chat| chat.at("id").str().to_owned());
            J::Arr(chats)
        }
        list => list,
    };
    let all = |filter: ProcessFilter, without_tool_calls: bool| {
        sorted(parse(
            &process_ops::get_all_processes_json(&database, &filter, without_tool_calls).unwrap(),
        ))
    };
    let expected = golden.at("getAllProcesses");
    let expected = |name: &str| sorted(expected.at(name).clone());
    compare("all", &expected("all"), &all(ProcessFilter::default(), false));
    compare(
        "excludeConversation",
        &expected("excludeConversation"),
        &all(ProcessFilter { exclude_conversation: true, ..Default::default() }, false),
    );
    compare(
        "excludeToolCalls",
        &expected("excludeToolCalls"),
        &all(
            ProcessFilter { ids: Some(vec!["p-0".into(), "p-1".into()]), ..Default::default() },
            true,
        ),
    );
}

#[test]
fn turn_rows_read_as_forge_mapped_them() {
    let golden = golden();
    let database = open();
    insert(&database, "processes", golden.at("turnProcessRow"));
    let cases = golden.at("turnRows").arr();
    for case in cases {
        insert(&database, "conversation_turns", case.at("row"));
    }
    database
        .prepare("UPDATE conversation_turns SET pinned_at = ? WHERE pinned_at IS NULL")
        .run(&Parameters::Positional(vec![Value::Text("2025-03-01T10:01:00.000Z".into())]))
        .unwrap();
    let all = parse(&process_ops::get_conversation_turns_json(&database, "t").unwrap());
    let turns = parse(&process_ops::get_turns_json(&database, "t").unwrap());
    let pinned = parse(&process_ops::get_pinned_turns_json(&database, "t").unwrap());
    let by_index = |list: &J, index: usize| {
        list.arr().iter().find(|t| t.get("turnIndex") == Some(&J::Num(index as f64))).cloned()
    };
    for (index, case) in cases.iter().enumerate() {
        let name = case.at("name").str();
        compare(
            &format!("{name} getConversationTurns"),
            case.at("getConversationTurns"),
            &by_index(&all, index).unwrap(),
        );
        compare(
            &format!("{name} getProcess"),
            case.at("getProcess"),
            &by_index(&turns, index).unwrap(),
        );
        match (case.get("getPinnedTurns"), by_index(&pinned, index)) {
            (Some(expected), Some(actual)) => {
                compare(&format!("{name} getPinnedTurns"), expected, &actual)
            }
            (None, None) => {}
            (expected, actual) => panic!("{name} pinned: {expected:?} vs {actual:?}"),
        }
    }
}

#[test]
fn workspace_rows_read_as_forge_mapped_them() {
    let golden = golden();
    let database = open();
    for case in golden.at("workspaceRows").arr() {
        insert(&database, "workspaces", case.at("row"));
    }
    let read = parse(&process_ops::get_workspaces_json(&database).unwrap());
    for case in golden.at("workspaceRows").arr() {
        let id = case.at("row").at("id");
        let actual = read.arr().iter().find(|w| w.get("id") == Some(id)).unwrap();
        compare(case.at("name").str(), case.at("read"), actual);
    }
}

#[test]
fn writes_store_the_rows_forge_stored() {
    let golden = golden();
    let database = open();
    for case in golden.at("processWrites").arr() {
        let name = case.at("name").str();
        process_ops::insert_process_json(
            &database,
            &raw(case.at("headJson")),
            &raw(case.at("turnsJson")),
        )
        .unwrap();
        let expected_process = &case.at("process").arr()[0];
        let id = expected_process.at("id").str();
        compare(
            &format!("{name} process row"),
            case.at("process"),
            &select(&database, "processes", &columns(expected_process), "id = ?", id),
        );
        if let Some(first) = case.at("turns").arr().first() {
            compare(
                &format!("{name} turn rows"),
                case.at("turns"),
                &select(
                    &database,
                    "conversation_turns",
                    &columns(first),
                    "process_id = ? ORDER BY turn_index",
                    id,
                ),
            );
        }
        compare(
            &format!("{name} read"),
            case.at("read"),
            &parse(&process_ops::get_process_json(&database, id).unwrap().unwrap()),
        );
    }

    process_ops::insert_process_json(&database, &raw(golden.at("updateBaseJson")), "[]").unwrap();
    for step in golden.at("updates").arr() {
        if step.get("error").is_some() {
            continue; // forge refuses turn updates before the store sees them.
        }
        let name = step.at("name").str();
        let keys =
            step.at("presentKeys").arr().iter().map(|k| k.str().to_owned()).collect::<Vec<_>>();
        let wrote =
            process_ops::update_process_json(&database, "u", &raw(step.at("updatesJson")), &keys)
                .unwrap();
        let events = step.at("events").arr();
        assert_eq!(wrote, !events.is_empty(), "{name}: wrote");
        let expected = &step.at("process").arr()[0];
        compare(
            name,
            step.at("process"),
            &select(&database, "processes", &columns(expected), "id = ?", "u"),
        );
    }

    for case in golden.at("workspaceWrites").arr() {
        let input = serde_json::to_string(&to_value(case.at("input"))).unwrap();
        process_ops::register_workspace_json(&database, &input).unwrap();
        let expected = &case.at("row").arr()[0];
        let id = expected.at("id").str();
        compare(
            case.at("name").str(),
            case.at("row"),
            &select(&database, "workspaces", &columns(expected), "id = ?", id),
        );
    }
    for case in golden.at("workspaceUpdates").arr() {
        let id = case.at("id").str();
        let keys =
            case.at("presentKeys").arr().iter().map(|k| k.str().to_owned()).collect::<Vec<_>>();
        let result =
            process_ops::update_workspace_json(&database, id, &raw(case.at("updatesJson")), &keys)
                .unwrap();
        match (case.at("result"), result) {
            (J::Null, None) => {}
            (expected, Some(actual)) => compare(id, expected, &parse(&actual)),
            (expected, None) => panic!("{id}: expected {expected:?}"),
        }
        if let Some(expected) = case.at("row").arr().first() {
            compare(
                id,
                case.at("row"),
                &select(&database, "workspaces", &columns(expected), "id = ?", id),
            );
        }
    }
}

fn to_value(json: &J) -> serde_json::Value {
    match json {
        J::Null => serde_json::Value::Null,
        J::Bool(b) => serde_json::Value::Bool(*b),
        J::Num(n) => serde_json::json!(n),
        J::Str(s) => serde_json::Value::String(s.clone()),
        J::Arr(items) => serde_json::Value::Array(items.iter().map(to_value).collect()),
        J::Obj(entries) => serde_json::Value::Object(
            entries.iter().map(|(k, v)| (k.clone(), to_value(v))).collect(),
        ),
    }
}

fn replace_now(json: J, now: &str) -> J {
    match json {
        J::Str(s) => J::Str(s.replace(now, "<now>")),
        J::Arr(items) => J::Arr(items.into_iter().map(|j| replace_now(j, now)).collect()),
        J::Obj(entries) => {
            J::Obj(entries.into_iter().map(|(k, v)| (k, replace_now(v, now))).collect())
        }
        other => other,
    }
}

#[test]
fn forks_copy_as_forge_did() {
    let golden = golden();
    let database = open();
    for setup in golden.at("forkSetup").arr() {
        process_ops::insert_process_json(
            &database,
            &raw(setup.at("headJson")),
            &raw(setup.at("turnsJson")),
        )
        .unwrap();
    }
    let now = "2099-01-01T00:00:00.000Z";
    for case in golden.at("forks").arr() {
        let name = case.at("name").str();
        let options = case.at("options");
        let text = |key: &str| {
            options.get(key).and_then(|v| if let J::Str(s) = v { Some(s.clone()) } else { None })
        };
        let fork_options = process_ops::ForkOptions {
            workspace_id: text("workspaceId"),
            working_directory: text("workingDirectory"),
            keep_title: options.get("keepTitle") == Some(&J::Bool(true)),
        };
        // forge passed only a numeric bound on.
        let up_to = match case.at("upTo") {
            J::Num(n) => Some(*n as i64),
            _ => None,
        };
        let forked = process_ops::fork_process(
            &database,
            case.at("from").str(),
            case.at("to").str(),
            up_to,
            &fork_options,
            now,
        )
        .unwrap();
        compare(name, case.at("forked"), &parse(&forked));
        let row = &case.at("row").arr()[0];
        let actual = select(&database, "processes", &columns(row), "id = ?", case.at("to").str());
        compare(name, case.at("row"), &replace_now(actual, now));
    }
    let missing =
        process_ops::fork_process(&database, "nope", "f9", None, &Default::default(), now)
            .unwrap_err();
    assert_eq!(missing.to_string(), golden.at("forkMissing").str());
}

#[test]
fn prompt_completion_and_context_match_forge() {
    let golden = golden();
    let database = open();
    let rows = golden.at("autocompleteRows");
    for row in rows.at("processes").arr() {
        insert(&database, "processes", row);
    }
    for row in rows.at("turns").arr() {
        insert(&database, "conversation_turns", row);
    }
    let completion =
        |prefix: &str, min: f64| match prompt_history::best_completion(&database, prefix, min)
            .unwrap()
        {
            Some(c) => J::Obj(vec![
                ("completion".into(), J::Str(c.text)),
                ("source".into(), J::Str(c.source)),
            ]),
            None => J::Null,
        };
    for case in golden.at("completions").arr() {
        let prefix = case.at("prefix").str();
        assert_eq!(case.at("best"), &completion(prefix, 3.0), "best {prefix:?}");
        assert_eq!(case.at("min1"), &completion(prefix, 1.0), "min1 {prefix:?}");
    }
    for case in golden.at("contexts").arr() {
        let prefix = case.at("prefix").str();
        let opts = case.at("opts");
        let text = |key: &str| opts.get(key).map(|v| v.str().to_owned());
        let options = prompt_history::AutocompleteOptions {
            workspace_id: text("workspaceId"),
            process_id: text("processId"),
            limit: opts.get("limit").map(|v| if let J::Num(n) = v { *n } else { panic!() }),
            include_global_history: opts.get("includeGlobalHistory") == Some(&J::Bool(true)),
        };
        let context = prompt_history::autocomplete_context(&database, prefix, &options).unwrap();
        let actual = parse(&context.to_json());
        compare(&format!("context {prefix:?}"), case.at("result"), &actual);
    }
}
