//! Replays what coc's TypeScript dream runs did against `dreams::run`: whole
//! runs from `fixtures/dream_run/golden.json`, and the chat selections and
//! analyses of `fixtures/dreams/golden.json`.

#[path = "support/chat_database.rs"]
mod chat_database;

use std::collections::{HashMap, VecDeque};

use coc_native_core::dreams::run::{
    analyze, run, select, DreamAsk, DreamHost, HostError, StepProcesses,
};
use coc_native_core::dreams::store::{DreamClock, DreamStore, FixedClock};
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::transcripts::json::Json;

fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or(&[])
}

fn text<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Json::as_str)
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// A value without the order of its keys, and without the system prompt coc
/// adds to a step.
fn sorted(value: &Json) -> Json {
    match value {
        Json::Arr(items) => Json::Arr(items.iter().map(sorted).collect()),
        Json::Obj(entries) => {
            let mut entries: Vec<_> = entries
                .iter()
                .filter(|(k, _)| k != "systemPrompt")
                .map(|(k, v)| (k.clone(), sorted(v)))
                .collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Json::Obj(entries)
        }
        other => other.clone(),
    }
}

fn same(actual: &Json, expected: &Json, what: &str) {
    assert_eq!(actual.stringify(), expected.stringify(), "{what}");
}

fn same_asks(actual: &[Json], expected: &[Json], what: &str) {
    same(&sorted(&Json::Arr(actual.to_vec())), &sorted(&Json::Arr(expected.to_vec())), what);
}

/// Answers a run from a scenario and notes what it asked.
struct Script {
    chats: Vec<Json>,
    turns: HashMap<String, Vec<Json>>,
    read_error: Option<String>,
    steps: VecDeque<Json>,
    clock: FixedClock,
    database: Option<Database>,
    asked: Vec<Json>,
}

impl Script {
    fn new(chats: &[Json]) -> Self {
        let entries = || chats.iter().map(|chat| (chat.get("entry").unwrap(), chat));
        Self {
            chats: entries().map(|(entry, _)| entry.clone()).collect(),
            turns: entries()
                .filter_map(|(entry, chat)| {
                    let turns = chat.get("turns")?.as_array()?.to_vec();
                    Some((text(entry, "id")?.to_owned(), turns))
                })
                .collect(),
            read_error: None,
            steps: VecDeque::new(),
            clock: FixedClock { now_ms: 0, suffixes: VecDeque::new() },
            database: None,
            asked: Vec::new(),
        }
    }
}

impl DreamHost for Script {
    fn ask(&mut self, ask: DreamAsk) -> Result<Json, HostError> {
        let fail = |message: &str, process_id: Option<&str>| {
            Err(HostError {
                id: None,
                message: message.to_owned(),
                process_id: process_id.map(str::to_owned),
            })
        };
        match ask {
            DreamAsk::Changed(run) => {
                self.asked.push(obj(vec![("changed", run.clone())]));
                Ok(Json::Null)
            }
            DreamAsk::Chats(query) => {
                self.asked.push(obj(vec![("chats", query)]));
                match &self.read_error {
                    Some(message) => fail(message, None),
                    None => Ok(Json::Arr(self.chats.clone())),
                }
            }
            DreamAsk::Turns(id) => {
                self.asked.push(obj(vec![("turns", Json::Str(id.to_owned()))]));
                Ok(self.turns.get(id).cloned().map_or(Json::Null, Json::Arr))
            }
            DreamAsk::Step(request) => {
                self.asked.push(obj(vec![("step", request.clone())]));
                let step = self.steps.pop_front().expect("a scripted step");
                if step.get("wipe").is_some() {
                    let database = self.database.as_ref().unwrap();
                    database.exec("DELETE FROM documents WHERE collection = 'dreams'").unwrap();
                }
                match text(&step, "error") {
                    Some(message) => fail(message, text(&step, "started")),
                    None => Ok(step),
                }
            }
        }
    }

    fn store<T>(&mut self, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T {
        operation(&mut self.clock)
    }
}

fn rows(database: &Database) -> Json {
    let rows = database
        .prepare("SELECT id, json FROM documents WHERE collection = 'dreams' ORDER BY id")
        .all(&Parameters::None)
        .unwrap();
    let column = |row: &coc_native_core::sqlite::Row, key: &str| match row.get(key) {
        Some(Value::Text(t)) => Json::Str(t.clone()),
        other => panic!("{key}: {other:?}"),
    };
    Json::Arr(
        rows.iter()
            .map(|row| obj(vec![("id", column(row, "id")), ("json", column(row, "json"))]))
            .collect(),
    )
}

/// The job coc's queue task becomes.
fn job(task: &Json) -> Json {
    let payload = task.get("payload").unwrap();
    let mut entries: Vec<(&str, Json)> = [
        "workspaceId",
        "trigger",
        "provider",
        "reasoningEffort",
        "timeoutMs",
        "confidenceThreshold",
        "maxCandidates",
        "conversationLimit",
    ]
    .iter()
    .filter_map(|key| Some((*key, payload.get(key)?.clone())))
    .collect();
    entries.extend(task.get("config").and_then(|c| c.get("model")).map(|m| ("model", m.clone())));
    entries.extend(task.get("processId").map(|id| ("parentProcessId", id.clone())));
    obj(entries)
}

#[test]
fn runs_match_typescript() {
    let golden = Json::parse(include_str!("fixtures/dream_run/golden.json")).unwrap();
    for scenario in golden.as_array().unwrap() {
        let database = chat_database::open();
        let store = DreamStore::new(database.clone()).unwrap();
        let mut host = Script::new(list(scenario, "chats"));
        host.database = Some(database.clone());
        host.read_error = text(scenario, "readError").map(str::to_owned);
        for (index, case) in list(scenario, "runs").iter().enumerate() {
            let what = format!("{} #{index}", text(scenario, "name").unwrap());
            let Some(Json::Num(now)) = case.get("nowMs") else { panic!("{what}: nowMs") };
            host.clock = FixedClock {
                now_ms: *now as i64,
                suffixes: list(case, "suffixes")
                    .iter()
                    .map(|s| s.as_str().unwrap().to_owned())
                    .collect(),
            };
            host.steps = list(case, "steps").iter().cloned().collect();
            host.asked.clear();
            if let Some(Json::Obj(added)) = case.get("addTurns") {
                for (id, turns) in added {
                    let more = turns.as_array().unwrap().iter().cloned();
                    host.turns.get_mut(id).unwrap().extend(more);
                }
            }
            match (run(&mut host, &store, &job(case.get("task").unwrap())), case.get("result")) {
                (Ok(result), Some(expected)) => same(&result, expected, &what),
                (Err(error), None) => {
                    assert_eq!(Some(error.to_string().as_str()), text(case, "error"), "{what}")
                }
                (actual, _) => panic!("{what}: {actual:?}"),
            }
            same_asks(&host.asked, list(case, "asked"), &what);
            same(&rows(&database), case.get("rows").unwrap(), &what);
        }
    }
}

#[test]
fn selections_match_typescript() {
    let golden = Json::parse(include_str!("fixtures/dreams/golden.json")).unwrap();
    for case in list(&golden, "selection") {
        let what = text(case, "name").unwrap();
        // The golden's `processes` mode built its entries in TypeScript for
        // stores without an index.
        if text(case, "mode") == Some("processes") {
            continue;
        }
        let mut host = Script::new(list(case, "processes"));
        match (select(&mut host, case.get("options").unwrap()), case.get("result")) {
            (Ok(result), Some(expected)) => same(&result, expected, what),
            (Err(error), None) => {
                assert_eq!(Some(error.to_string().as_str()), text(case, "error"), "{what}")
            }
            (actual, _) => panic!("{what}: {actual:?}"),
        }
    }
}

#[test]
fn analyses_match_typescript() {
    let golden = Json::parse(include_str!("fixtures/dreams/golden.json")).unwrap();
    for case in list(&golden, "analyze") {
        let what = text(case, "name").unwrap();
        let mut host = Script::new(&[]);
        let ids = ["analyzer-proc", "critic-proc"];
        host.steps = list(case, "responses")
            .iter()
            .zip(ids)
            .map(|(response, id)| {
                obj(vec![("processId", Json::Str(id.into())), ("response", response.clone())])
            })
            .collect();
        let outcome =
            analyze(&mut host, case.get("options").unwrap(), &mut StepProcesses::default());
        match (outcome, case.get("result")) {
            (Ok(result), Some(expected)) => same(&result, expected, what),
            (Err(error), None) => {
                assert_eq!(Some(error.to_string().as_str()), text(case, "error"), "{what}")
            }
            (actual, _) => panic!("{what}: {actual:?}"),
        }
        let steps: Vec<Json> =
            host.asked.iter().map(|ask| ask.get("step").unwrap().clone()).collect();
        same_asks(&steps, list(case, "requests"), what);
    }
}
