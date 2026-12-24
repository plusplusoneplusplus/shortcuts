//! Replays `fixtures/task_comments/golden.json` (what coc's TypeScript task
//! and diff comment code answered before the port) against
//! `comments::{stored, ask_ai, relocate}`.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::comments::ask_ai::{ask_ai_prompt, AskAiSubject};
use coc_native_core::comments::items::{resolution_task_input, PathFlavour};
use coc_native_core::comments::relocate::relocate_comments;
use coc_native_core::comments::stored::{
    diff_storage_key, is_valid_diff_storage_key, is_valid_workspace_id, DiffFilter, Refused,
    StoredComments, StoredKind,
};
use coc_native_core::comments::JsJson;
use coc_native_core::sqlite::{Parameters, Value};
use coc_native_core::storage_snapshot::json::{utf16, ObjectBuilder};

fn golden() -> JsJson {
    JsJson::parse(include_str!("fixtures/task_comments/golden.json")).unwrap()
}

fn cases<'a>(v: &'a JsJson, key: &str) -> &'a [JsJson] {
    v.get(key).and_then(JsJson::as_array).unwrap()
}

fn text(v: &JsJson) -> String {
    v.as_units().map(String::from_utf16_lossy).unwrap()
}

fn text_at(v: &JsJson, key: &str) -> Option<String> {
    v.get(key).filter(|v| v.as_units().is_some()).map(text)
}

fn flag(v: &JsJson, key: &str) -> bool {
    v.get(key) == Some(&JsJson::Bool(true))
}

#[test]
fn keys_match_typescript() {
    let g = golden();
    for case in cases(&g, "workspaceId") {
        let input = text_at(case, "input").unwrap();
        assert_eq!(is_valid_workspace_id(&input), flag(case, "output"), "{input:?}");
    }
    for case in cases(&g, "diffKey") {
        let input = text_at(case, "input").unwrap();
        assert_eq!(is_valid_diff_storage_key(&input), flag(case, "output"), "{input:?}");
    }
    for case in cases(&g, "diffHash") {
        let part = |key| text_at(case.get("input").unwrap(), key).unwrap();
        assert_eq!(
            diff_storage_key(
                &part("repositoryId"),
                &part("oldRef"),
                &part("newRef"),
                &part("filePath")
            ),
            text_at(case, "output").unwrap()
        );
    }
}

#[test]
fn ask_ai_prompts_match_typescript() {
    for case in cases(&golden(), "ask") {
        let subject = if flag(case, "diff") { AskAiSubject::Diff } else { AskAiSubject::Document };
        let body = case.get("body").unwrap();
        assert_eq!(
            ask_ai_prompt(subject, case.get("comment").unwrap(), body),
            text_at(case, "output").unwrap(),
            "{}",
            body.stringify()
        );
    }
}

#[test]
fn a_question_leaves_out_what_the_comment_does_not_have() {
    let comment = JsJson::parse("{}").unwrap();
    let body = JsJson::parse(r#"{"question":"Why?"}"#).unwrap();
    assert_eq!(
        ask_ai_prompt(AskAiSubject::Document, &comment, &body),
        "Context: The user is reviewing a markdown task document.\nQuestion: Why?\n\nProvide a clear, actionable response."
    );
}

#[test]
fn relocation_matches_typescript() {
    for case in cases(&golden(), "relocate") {
        let content = text_at(case, "content").unwrap();
        let moved = relocate_comments(&content, cases(case, "comments"));
        assert_eq!(
            moved.map_or(JsJson::Null, JsJson::Arr).stringify(),
            case.get("output").unwrap().stringify(),
            "{content:?}"
        );
    }
}

#[test]
fn a_comment_with_a_broken_anchor_stays() {
    let comments = JsJson::parse(
        r#"[{"id":"a","selection":{"startLine":0,"endLine":1,"startColumn":1,"endColumn":2},"anchor":{"selectedText":"x","contextBefore":"","contextAfter":"","originalLine":1,"textHash":"h"}},
            {"id":"b","selection":{"startLine":1},"anchor":{"selectedText":"x"}}]"#,
    )
    .unwrap();
    assert_eq!(relocate_comments("one x two", comments.as_array().unwrap()), None);
}

fn refused(r: Refused) -> JsJson {
    ObjectBuilder::new()
        .set("error", Some(JsJson::string(&r.message)))
        .set("status", r.status.map(|n| JsJson::Num(f64::from(n))))
        .build()
}

/// A comma-separated query list, as `diff-comments-handler.ts` reads it.
fn list(query: Option<&JsJson>, key: &str) -> Vec<String> {
    let value = query.and_then(|q| text_at(q, key)).unwrap_or_default();
    value.split(',').map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned).collect()
}

/// The answer of a "Resolve with AI" request as the server gives it.
fn resolve(store: &StoredComments, scenario: &JsJson, ws: &str, step: &JsJson) -> JsJson {
    let key = text_at(step, "key");
    let task_root = text_at(scenario, "taskRoot").unwrap();
    let absolute = key.as_deref().map(|key| format!("{task_root}/{key}"));
    let body = step.get("body").unwrap();
    match store.prepare_resolve(ws, key.as_deref(), absolute.as_deref(), body).unwrap() {
        Err(r) => ObjectBuilder::new().set("answer", Some(refused(r))).build(),
        Ok(prepared) => {
            let total = JsJson::Num(prepared.total as f64);
            let answer = ObjectBuilder::new()
                .set("taskId", Some(JsJson::string("task-1")))
                .set("totalCount", flag(scenario, "diff").then_some(total));
            let mut run = prepared.run;
            run.assign(&utf16("workspaceId"), JsJson::string(ws));
            run.assign(&utf16("rootPath"), JsJson::string("/repo"));
            ObjectBuilder::new()
                .set("answer", Some(answer.build()))
                .set("input", Some(resolution_task_input(&run, PathFlavour::Posix, "/")))
                .build()
        }
    }
}

fn run_step(store: &StoredComments, scenario: &JsJson, step: &JsJson, now: &str) -> JsJson {
    let ws = text_at(step, "ws").unwrap_or_else(|| "ws".to_owned());
    let key = text_at(step, "key");
    let target = key.clone().unwrap_or_default();
    let query = step.get("query");
    let param = |name| query.and_then(|q| text_at(q, name));
    let output = step.get("output").unwrap();
    let made = output.get("comment").filter(|c| c.is_js_object()).unwrap_or(output);
    let id = made.get("id").map(text).unwrap_or_default();
    match text_at(step, "op").unwrap().as_str() {
        "read" => JsJson::Arr(store.read(&ws, &target).unwrap()),
        "write" => {
            store.write(&ws, &target, cases(step, "comments").to_vec(), 5).unwrap();
            JsJson::Null
        }
        "create" => {
            let body = step.get("body").unwrap();
            match store.create(&ws, key.as_deref(), body, &id, now, 5).unwrap() {
                Err(r) => refused(r),
                Ok((comment, key)) => ObjectBuilder::new()
                    .set("comment", Some(comment))
                    .set("key", Some(JsJson::string(&key)))
                    .build(),
            }
        }
        "add" => {
            let fields = step.get("fields").unwrap().clone();
            store.add(&ws, &target, fields, &id, now, 5).unwrap()
        }
        "update" => {
            let id = text_at(step, "id").unwrap();
            store
                .update(&ws, &target, &id, step.get("updates").unwrap(), now, 5)
                .unwrap()
                .unwrap_or(JsJson::Null)
        }
        "listAll" => JsJson::Arr(
            store.list_all(&ws, param("oldRef").as_deref(), param("newRef").as_deref()).unwrap(),
        ),
        "counts" => {
            let filter = DiffFilter {
                old_ref: param("oldRef"),
                new_ref: param("newRef"),
                statuses: list(query, "status"),
            };
            store.counts(&ws, &filter).unwrap()
        }
        "totals" => store.totals(&ws, &list(query, "commits"), list(query, "status")).unwrap(),
        "resolve" => resolve(store, scenario, &ws, step),
        other => panic!("unknown step {other}"),
    }
}

fn row(values: Vec<Value>) -> Parameters {
    Parameters::Positional(values)
}

#[test]
fn stores_match_typescript() {
    let g = golden();
    let now = text_at(&g, "now").unwrap();
    for scenario in cases(&g, "stores") {
        let name = text_at(scenario, "name").unwrap();
        let (kind, collection) = if flag(scenario, "diff") {
            (StoredKind::Diff, "diff-comments")
        } else {
            (StoredKind::Task, "tasks-comments")
        };
        let database = chat_database::open();
        let store = StoredComments::new(database.clone(), kind).unwrap();
        for seeded in cases(scenario, "rows") {
            let mut values = vec![Value::Text(collection.to_owned())];
            values.extend(seeded.as_array().unwrap().iter().map(|v| Value::Text(text(v))));
            database
                .prepare("INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, 1)")
                .run(&row(values))
                .unwrap();
        }
        for (index, step) in cases(scenario, "steps").iter().enumerate() {
            assert_eq!(
                run_step(&store, scenario, step, &now).stringify(),
                step.get("output").unwrap().stringify(),
                "{name}, step {index}"
            );
        }
        let rows = database
            .prepare("SELECT workspace_id, id, json FROM documents WHERE collection = ? ORDER BY workspace_id, id")
            .all(&row(vec![Value::Text(collection.to_owned())]))
            .unwrap();
        let documents: Vec<Vec<String>> = rows
            .iter()
            .map(|r| {
                ["workspace_id", "id", "json"]
                    .iter()
                    .map(|c| match r.get(*c) {
                        Some(Value::Text(v)) => v.clone(),
                        other => panic!("{other:?}"),
                    })
                    .collect()
            })
            .collect();
        let expected: Vec<Vec<String>> = cases(scenario, "documents")
            .iter()
            .map(|r| r.as_array().unwrap().iter().map(text).collect())
            .collect();
        assert_eq!(documents, expected, "{name}");
    }
}

#[test]
fn a_record_that_is_not_json_is_an_error() {
    let database = chat_database::open();
    let store = StoredComments::new(database.clone(), StoredKind::Diff).unwrap();
    database
        .prepare("INSERT INTO documents VALUES ('diff-comments', 'ws', 'k', '{', 1)")
        .run(&row(vec![]))
        .unwrap();
    assert_eq!(
        store.read("ws", "k").unwrap_err().to_string(),
        "Comment record k is not valid JSON"
    );
}
