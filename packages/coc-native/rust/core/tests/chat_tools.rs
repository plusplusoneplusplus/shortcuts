//! Replays what the TypeScript side notes, prompt autocomplete, chat image,
//! thread resolve and chat list code answered before it moved here
//! (`fixtures/chat_tools/golden.json`).

use std::sync::LazyLock;

use coc_native_core::chat_tools::side_notes::{file_name, SideNotes};
use coc_native_core::chat_tools::{self, thread_resolve::ThreadResolveRequests};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::chat_layout::{
    ChatFolder, ChatGroup, ChatLayout, LayoutError, PinItem,
};
use coc_native_core::store::schema;

static GOLDEN: LazyLock<Js> =
    LazyLock::new(|| Js::parse(include_str!("fixtures/chat_tools/golden.json")).expect("golden"));

#[test]
fn autocomplete_chooses_only_available_catalog_models() {
    let choose = |models: &str, requested: &str| {
        chat_tools::run(&Js::obj(vec![
            ("op", Js::str("autocompleteModel")),
            ("models", Js::parse(models).unwrap()),
            ("requested", Js::str(requested)),
        ]))
        .unwrap()
    };
    let models = r#"[
        {"id":"disabled","policy":{"state":"disabled"},"billing":{"multiplier":0}},
        {"id":"reasoning","supportedReasoningEfforts":["low"],"billing":{"multiplier":0}},
        {"id":"large","billing":{"multiplier":2}},
        {"id":"small","billing":{"multiplier":0.25}},
        {"id":"unknown-cost"}
    ]"#;
    assert_eq!(choose(models, "").prop("model"), Js::str("reasoning"));
    assert_eq!(choose(models, "").prop("reasoningEffort"), Js::str("low"));
    assert_eq!(choose(models, " large ").prop("model"), Js::str("large"));
    for model in ["disabled", "retired"] {
        let status = choose(models, model);
        assert_eq!(status.prop("model"), Js::str(model));
        assert_eq!(status.prop("error"), Js::str(format!("Model \"{model}\" is not available.")));
    }
    assert_eq!(
        choose("[]", "").prop("error"),
        Js::str("No available model for typing suggestions.")
    );
    assert_eq!(choose(r#"[{"id":"new-model"}]"#, "").prop("model"), Js::str("new-model"));
    assert_eq!(choose(r#"[{"id":"first"},{"id":"second"}]"#, "").prop("model"), Js::str("first"));
    assert_eq!(
        choose(r#"[{"id":"only-reasoning","supportedReasoningEfforts":["low"]}]"#, "")
            .prop("model"),
        Js::str("only-reasoning")
    );
    let without_cost = r#"[
        {"id":"auto"},
        {"id":"old-small"},
        {"id":"current-small","supportedReasoningEfforts":["low","high"]}
    ]"#;
    assert_eq!(choose(without_cost, "").prop("model"), Js::str("current-small"));
    assert_eq!(choose(without_cost, "current-small").prop("reasoningEffort"), Js::Undef);
    let select = |requested: &str, failures: f64| {
        chat_tools::run(&Js::obj(vec![
            ("op", Js::str("autocompleteModel")),
            ("models", Js::parse(without_cost).unwrap()),
            ("requested", Js::str(requested)),
            ("failures", Js::obj(vec![("current-small", Js::Num(failures))])),
        ]))
        .unwrap()
    };
    assert_eq!(select("", 2.0).prop("model"), Js::str("current-small"));
    assert_eq!(select("", 3.0).prop("model"), Js::str("old-small"));
    assert_eq!(select("current-small", 4.0).prop("model"), Js::str("current-small"));
}

#[test]
fn autocomplete_reads_recorded_haiku_json_without_accepting_plain_prose() {
    let recorded =
        Js::parse(include_str!("fixtures/chat_tools/haiku-4.5-autocomplete.json")).unwrap();
    let run = |op: &str, fields: Vec<(&str, Js)>| {
        let mut input = vec![("op", Js::str(op))];
        input.extend(fields);
        chat_tools::run(&Js::obj(input)).unwrap()
    };
    assert_eq!(
        run(
            "completionPrompt",
            vec![("prefix", recorded.prop("prefix")), ("context", Js::obj(vec![])),]
        ),
        recorded.prop("prompt")
    );
    let parse = |response: Js| {
        run(
            "completion",
            vec![
                ("response", response),
                ("prefix", recorded.prop("prefix")),
                ("maxChars", Js::Num(160.0)),
            ],
        )
    };
    assert_eq!(parse(recorded.prop("response")), recorded.prop("completion"));
    for response in [
        "Here is the JSON:\n{\"completion\":\"edge cases\"}",
        "Here is the JSON:\n```json\n{\"completion\":\"edge cases\"}\n```",
        "```\n{\"completion\":\"edge cases\"}\n```",
    ] {
        assert_eq!(parse(Js::str(response)), Js::str("edge cases"));
    }
    assert_eq!(
        parse(Js::str("Result: {\"completion\":\"a } boundary\"}")),
        Js::str("a } boundary")
    );
    for response in [
        "Add a regression test for null handling and edge cases.",
        "Sure, here is more.",
        "\"edge cases\"",
        "{\"completion\":null}",
        "```json\n{\"completion\":\"Sure, here is more.\"}\n```",
        "Here is the JSON: {\"completion\":",
        "} {",
        "{\"completion\":\"edge cases\"} and then a long explanation",
    ] {
        assert_eq!(parse(Js::str(response)), Js::Null, "{response}");
    }
    assert_eq!(
        parse(Js::str(format!("{}{{\"completion\":\"edge cases\"}}", "x".repeat(161)))),
        Js::Null
    );
}

#[test]
fn autocomplete_distinguishes_valid_empty_answers_from_invalid_form() {
    let parse = |response: &str| {
        chat_tools::run(&Js::obj(vec![
            ("op", Js::str("completionResult")),
            ("response", Js::str(response)),
            ("prefix", Js::str("fix the ")),
            ("maxChars", Js::Num(16.0)),
        ]))
        .unwrap()
    };
    assert_eq!(
        parse(r#"{"completion":"bug"}"#),
        Js::obj(vec![("kind", Js::str("suggestion")), ("completion", Js::str("bug")),])
    );
    for response in [
        r#"{"completion":null}"#,
        "```json\n{\"completion\":null}\n```",
        r#"{"completion":""}"#,
        r#"{"completion":"   "}"#,
        r#"{"completion":"fix the "}"#,
        r#"{"completion":"this is far too long to show"}"#,
        r#"{"completion":"Sure, here is more."}"#,
    ] {
        assert_eq!(parse(response).prop("kind"), Js::str("empty"), "{response}");
    }
    for response in
        ["", "A normal sentence.", "{}", "null", r#"{"completion":42}"#, r#"{"completion":false}"#]
    {
        assert_eq!(parse(response).prop("kind"), Js::str("invalid"), "{response}");
    }
}

fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => panic!("a list, got {value:?}"),
    }
}

fn string(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) => Some(text),
        _ => None,
    }
}

fn need(value: &Js, key: &str) -> String {
    string(value, key).unwrap_or_else(|| panic!("no {key} in {value:?}"))
}

fn strings(value: Js) -> Vec<String> {
    list(value).iter().map(Js::js_string).collect()
}

fn json(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

#[test]
fn answers_match_the_typescript() {
    let cases = list(GOLDEN.prop("cases"));
    assert!(cases.len() > 1500);
    for case in cases {
        let mut op = case.prop("op");
        let expected = case.prop("value");
        let answer = match need(&op, "op").as_str() {
            "imageIds" => Js::Str(chat_tools::image_ids_block(&strings(op.prop("images")))),
            "resolveImages" => {
                let images = strings(op.prop("images"));
                match chat_tools::chat_image_attachments(&list(op.prop("ids")), &images) {
                    Err(error) => Js::obj(vec![("error", Js::Str(error))]),
                    Ok(found) => {
                        let found = found.into_iter().map(|a| {
                            Js::obj(vec![
                                ("name", Js::Str(a.name)),
                                ("mimeType", Js::Str(a.mime_type)),
                                ("size", Js::Num(a.size as f64)),
                                ("dataUrl", Js::str(&images[a.image])),
                            ])
                        });
                        Js::obj(vec![("attachments", Js::Arr(found.collect()))])
                    }
                }
            }
            "threadVerdict" => {
                // The caller parses the date.
                let at = need(&op, "requestedAt");
                let at = at.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond() as f64);
                op.set("requestedAt", Js::opt_num(at));
                chat_tools::run(&op).unwrap()
            }
            "autocompleteSettings" => {
                let answer = chat_tools::run(&op).unwrap();
                // With AI off the TypeScript showed no other setting.
                if answer.prop("enabled").truthy() {
                    answer
                } else {
                    Js::obj(vec![("enabled", Js::Bool(false))])
                }
            }
            _ => chat_tools::run(&op).unwrap(),
        };
        let sorted = |value: &Js| {
            let mut entries = value.js_entries().into_iter().cloned().collect::<Vec<_>>();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            if entries.is_empty() {
                json(value)
            } else {
                json(&Js::Obj(entries))
            }
        };
        assert_eq!(sorted(&answer), sorted(&expected), "{}", json(&op));
    }
    assert!(chat_tools::run(&Js::obj(vec![("op", Js::str("other"))])).is_err());
}

#[test]
fn side_note_files_match_the_typescript() {
    for run in list(GOLDEN.prop("files")) {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let folder = dir.path().join("repos").join("w").join("chat-sidenotes");
        let file = folder.join(file_name("queue_1"));
        if let Some(start) = string(&run, "start") {
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(&file, start).unwrap();
        }
        let notes = SideNotes::new(data_dir, "w", "queue_1");
        for step in list(run.prop("steps")) {
            let id = string(&step, "id").unwrap_or_default();
            let answer = match need(&step, "kind").as_str() {
                "add" => notes.add(&step.prop("note"), &id, &need(&step, "now")).unwrap(),
                "reply" => notes.append_turn(&id, &step.prop("turn")).unwrap().unwrap_or(Js::Null),
                "delete" => Js::Bool(notes.delete(&id).unwrap()),
                _ => Js::Arr(notes.list()),
            };
            assert_eq!(json(&answer), json(&step.prop("result")), "{}", json(&step));
            if let Some(expected) = string(&step, "file") {
                assert_eq!(std::fs::read_to_string(&file).unwrap(), expected);
            }
        }
    }
}

#[test]
fn a_full_side_note_thread_takes_no_more_turns() {
    let dir = tempfile::tempdir().unwrap();
    let notes = SideNotes::new(dir.path().to_str().unwrap(), "w", "chat");
    notes.add(&Js::obj(vec![("answer", Js::str("a"))]), "n", "now").unwrap();
    let turn = Js::obj(vec![("question", Js::str("q")), ("answer", Js::str("a"))]);
    for turns in 2..=10 {
        let note = notes.append_turn("n", &turn).unwrap().expect("room");
        assert_eq!(list(note.prop("turns")).len(), turns);
    }
    assert_eq!(notes.append_turn("n", &turn).unwrap(), None);
}

fn folder(f: ChatFolder) -> Js {
    Js::obj(vec![
        ("id", Js::Str(f.id)),
        ("name", Js::Str(f.name)),
        ("color", Js::Str(f.color)),
        ("sortIndex", Js::Num(f.sort_index)),
        ("createdAt", Js::Str(f.created_at)),
        ("updatedAt", Js::Str(f.updated_at)),
    ])
}

fn group(g: ChatGroup) -> Js {
    Js::obj(vec![
        ("type", Js::Str(g.group_type)),
        ("groupId", Js::Str(g.group_id)),
        ("pinnedAt", Js::opt_str(g.pinned_at.as_deref())),
        ("folderId", Js::opt_str(g.folder_id.as_deref())),
    ])
}

fn arrange(layout: &ChatLayout, step: &Js) -> Result<Js, LayoutError> {
    let ws = need(step, "ws");
    let id = string(step, "id").unwrap_or_default();
    let ms = step.prop("now").to_number() as i64;
    let now = coc_native_core::notes_fs::format_iso_instant(ms);
    let (name, color) = (string(step, "name"), string(step, "color"));
    let folder_id = string(step, "folderId");
    Ok(match need(step, "op").as_str() {
        "createFolder" => {
            folder(layout.create_folder(&ws, &id, &name.unwrap(), color.as_deref(), &now)?)
        }
        "updateFolder" => {
            let sort_index = match step.prop("sortIndex") {
                Js::Num(index) => Some(index),
                _ => None,
            };
            folder(layout.update_folder(
                &ws,
                &id,
                name.as_deref(),
                color.as_deref(),
                sort_index,
                &now,
            )?)
        }
        "deleteFolder" => {
            let held = layout.delete_folder(&ws, &id)?;
            let groups =
                held.groups.iter().map(|g| Js::Str(format!("{}:{}", g.group_type, g.group_id)));
            Js::obj(vec![
                ("unfiled", Js::Arr(held.chats.into_iter().map(Js::Str).collect())),
                ("unfiledGroups", Js::Arr(groups.collect())),
            ])
        }
        "listFolders" => Js::Arr(layout.folders(&ws)?.into_iter().map(folder).collect()),
        "listGroups" => Js::Arr(layout.groups(&ws)?.into_iter().map(group).collect()),
        "pinGroup" => {
            let pinned = step.prop("pinned").truthy();
            group(layout.pin_group(&ws, &need(step, "type"), &need(step, "groupId"), pinned, ms)?)
        }
        "fileGroup" => {
            let (kind, id) = (need(step, "type"), need(step, "groupId"));
            group(layout.file_group(&ws, &kind, &id, folder_id.as_deref(), ms)?)
        }
        "pinOrder" => {
            let items: Vec<PinItem> = list(step.prop("entries"))
                .iter()
                .map(|e| PinItem { group_type: string(e, "type"), id: need(e, "id") })
                .collect();
            let order = layout.set_pin_order(&ws, &items, ms)?;
            let chats = order
                .chats
                .into_iter()
                .map(|(id, at)| Js::obj(vec![("id", Js::Str(id)), ("pinnedAt", Js::Str(at))]));
            Js::obj(vec![
                ("chats", Js::Arr(chats.collect())),
                ("groups", Js::Arr(order.groups.into_iter().map(group).collect())),
            ])
        }
        "fileChat" => {
            layout.file_chat(&ws, &need(step, "processId"), folder_id.as_deref(), &now)?;
            Js::Null
        }
        "folderOf" => Js::opt_str(layout.folder_of(&ws, &need(step, "processId"))?.as_deref()),
        other => panic!("{other}"),
    })
}

fn rows(database: &Database, sql: &str) -> Vec<Vec<(String, String)>> {
    database
        .prepare(sql)
        .all(&Parameters::None)
        .unwrap()
        .into_iter()
        .map(|row| {
            let mut row: Vec<_> = row
                .into_iter()
                .map(|(name, value)| {
                    let value = match value {
                        Value::Null => "null".to_owned(),
                        Value::Integer(n) => n.to_string(),
                        Value::Text(text) => text,
                        other => format!("{other:?}"),
                    };
                    (name, value)
                })
                .collect();
            row.sort();
            row
        })
        .collect()
}

fn recorded(rows: Js) -> Vec<Vec<(String, String)>> {
    list(rows)
        .iter()
        .map(|row| {
            let mut row: Vec<_> =
                row.js_entries().into_iter().map(|(k, v)| (k.clone(), v.js_string())).collect();
            row.sort();
            row
        })
        .collect()
}

#[test]
fn chat_list_changes_match_the_typescript() {
    for run in list(GOLDEN.prop("layouts")) {
        let database = Database::open(":memory:", false).unwrap();
        schema::initialize(&database).unwrap();
        for (id, ws, pinned) in [
            ("c1", "w1", "'2026-12-18T11:59:55.000Z'"),
            ("c2", "w1", "'2026-12-18T11:59:55.000Z'"),
            ("c3", "w1", "NULL"),
            ("c4", "w2", "'2026-12-18T11:59:55.000Z'"),
        ] {
            database
                .exec(&format!(
                    "INSERT INTO processes (id, workspace_id, type, status, start_time, prompt_preview, pinned_at) \
                     VALUES ('{id}', '{ws}', 'chat', 'completed', '2026', '', {pinned})"
                ))
                .unwrap();
        }
        database
            .exec("INSERT INTO task_groups (workspace_id, group_id, type, status, hidden, created_at, updated_at) VALUES ('w1','run-1','ralph','running',0,'2026','2026')")
            .unwrap();
        let layout = ChatLayout::new(database.clone()).unwrap();
        for step in list(run.prop("steps")) {
            let error = step.prop("error");
            match arrange(&layout, &step) {
                Ok(answer) => {
                    assert!(!error.truthy(), "{}", json(&step));
                    let expected = step.prop("result");
                    assert_eq!(json(&answer), json(&expected), "{}", json(&step));
                }
                Err(LayoutError::Database(error)) => panic!("{error:?}: {}", json(&step)),
                Err(LayoutError::Invalid(message)) => {
                    assert_eq!(message, need(&error, "message"), "{}", json(&step));
                    assert_eq!(error.prop("status"), Js::Num(400.0));
                }
                Err(LayoutError::NotFound(message)) => {
                    assert_eq!(message, need(&error, "message"), "{}", json(&step));
                    assert_eq!(error.prop("status"), Js::Num(404.0));
                }
            }
        }
        for (table, sql) in [
            ("groups", "SELECT * FROM task_groups ORDER BY workspace_id, group_id"),
            ("members", "SELECT workspace_id, group_id, role, process_id FROM task_group_members ORDER BY id"),
            ("documents", "SELECT * FROM documents ORDER BY collection, workspace_id, id"),
            ("pins", "SELECT id, pinned_at FROM processes ORDER BY id"),
        ] {
            assert_eq!(rows(&database, sql), recorded(run.prop(table)), "{table}");
        }
    }
}

#[test]
fn a_pin_order_holds_at_most_500_items() {
    let database = Database::open(":memory:", false).unwrap();
    schema::initialize(&database).unwrap();
    let layout = ChatLayout::new(database).unwrap();
    let items: Vec<PinItem> =
        (0..501).map(|n| PinItem { group_type: None, id: format!("c{n}") }).collect();
    assert!(layout.set_pin_order("w", &items[..500], 0).is_ok());
    assert!(matches!(layout.set_pin_order("w", &items, 0), Err(LayoutError::Invalid(_))));
}

#[test]
fn thread_resolve_requests_are_kept_per_chat() {
    let database = Database::open(":memory:", false).unwrap();
    let requests = ThreadResolveRequests::new(database.clone()).unwrap();
    requests.request("b", "2026-02").unwrap();
    requests.request("a", "2026-03").unwrap();
    requests.request("b", "2026-01").unwrap();
    let reopened = ThreadResolveRequests::new(database).unwrap();
    let pair = |a: &str, b: &str| (a.to_owned(), b.to_owned());
    assert_eq!(reopened.list().unwrap(), [pair("b", "2026-01"), pair("a", "2026-03")]);
    assert!(reopened.cancel("b").unwrap());
    assert!(!reopened.cancel("b").unwrap());
    assert_eq!(requests.list().unwrap(), [pair("a", "2026-03")]);
}
