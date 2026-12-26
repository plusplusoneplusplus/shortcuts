//! Replays `fixtures/notes_files/golden.json`: what coc's TypeScript notes
//! folder answered before `notes_files`, `notes_fs::sorted` and
//! `store::note_chat` replaced it. `generate-golden.cjs` describes the
//! sections.

// The search and on-disk replays run on POSIX only.
#![cfg_attr(not(unix), allow(dead_code))]

use std::collections::HashMap;
use std::sync::LazyLock;

use coc_native_core::notes_files::comments::{comments_from_file, new_comment};
use coc_native_core::notes_files::paths::{normalize_relative_note_path, note_section_path};
use coc_native_core::notes_files::search_scopes::{Refresh, Scope, SearchScopes};
use coc_native_core::notes_fs::{
    apply_order, sort_tree, NotesTree, SortedEntry, TreeEntry, TreeEntryKind,
};
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::json::JsJson;
use coc_native_core::store::note_chat::{self, NoteChatBinding};
use serde_json::{json, Map, Value};

static GOLDEN: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("fixtures/notes_files/golden.json")).unwrap()
});

fn section(name: &str) -> &'static Vec<Value> {
    GOLDEN[name].as_array().unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| s(x).to_owned()).collect()
}

fn js(v: &Value) -> JsJson {
    JsJson::parse(&v.to_string()).unwrap()
}

fn value(v: &JsJson) -> Value {
    serde_json::from_str(&v.stringify()).unwrap()
}

// ── Tree ─────────────────────────────────────────────────────────────────────

fn scan(level: &Value) -> NotesTree {
    let entries = level["entries"].as_array().unwrap().iter().map(|e| {
        let folder = e.get("children").map(|children| {
            scan(&json!({ "entries": children, "explicitOrder": e["explicitOrder"] }))
        });
        let (children, explicit_order) =
            folder.map_or((None, None), |f| (Some(f.entries), Some(f.explicit_order)));
        TreeEntry {
            name: s(&e["name"]).to_owned(),
            path: s(&e["path"]).to_owned(),
            kind: match s(&e["kind"]) {
                "notebook" => TreeEntryKind::Notebook,
                "section" => TreeEntryKind::Section,
                _ => TreeEntryKind::Page,
            },
            last_modified_at: e["lastModifiedAt"].as_str().map(str::to_owned),
            children,
            explicit_order,
        }
    });
    NotesTree { entries: entries.collect(), explicit_order: strings(&level["explicitOrder"]) }
}

fn node(entry: SortedEntry) -> Value {
    let mut out = Map::new();
    out.insert("name".into(), json!(entry.name));
    out.insert("path".into(), json!(entry.path));
    out.insert("type".into(), json!(entry.kind.as_str()));
    if let Some(at) = entry.last_modified_at {
        out.insert("lastModifiedAt".into(), json!(at));
    }
    if let Some(children) = entry.children {
        out.insert("children".into(), children.into_iter().map(node).collect());
    }
    Value::Object(out)
}

#[test]
fn the_tree_is_in_the_order_the_typescript_showed() {
    for (i, case) in section("tree").iter().enumerate() {
        let sorted: Value = sort_tree(scan(&case["scan"])).into_iter().map(node).collect();
        assert_eq!(sorted, case["tree"], "tree {i}");
    }
}

#[test]
fn an_explicit_order_comes_first() {
    for case in section("orders") {
        let items = strings(&case["items"]);
        let ordered = apply_order(items, |x| x, &strings(&case["order"]));
        assert_eq!(json!(ordered), case["result"], "{case}");
    }
}

// ── Paths and comments ───────────────────────────────────────────────────────

#[test]
fn note_paths_normalize_as_before() {
    for case in section("paths") {
        let normalized = normalize_relative_note_path(s(&case["input"]));
        assert_eq!(json!(normalized), case["normalized"], "{case}");
        let section = normalized.as_deref().and_then(note_section_path);
        assert_eq!(json!(section), case["section"], "{case}");
    }
}

#[test]
fn both_sidecar_versions_read_as_version_2() {
    let golden = JsJson::parse(include_str!("fixtures/notes_files/golden.json")).unwrap();
    for case in golden.get("sidecars").and_then(JsJson::as_array).unwrap() {
        let comments = JsJson::Arr(comments_from_file(case.get("file").unwrap()));
        assert_eq!(
            comments.stringify(),
            case.get("comments").unwrap().stringify(),
            "{}",
            case.stringify()
        );
    }
}

#[test]
fn new_comments_are_checked_and_built_as_before() {
    for case in section("newComments") {
        let made = match new_comment(&js(&case["body"]), "<uuid>", "<now>") {
            Ok(comment) => value(&comment),
            Err(error) => json!({ "error": error }),
        };
        assert_eq!(made, case["result"], "{case}");
    }
}

// ── Chat bindings ────────────────────────────────────────────────────────────

fn row(b: &NoteChatBinding) -> Value {
    json!({ "taskId": b.task_id, "createdAt": b.created_at })
}

#[test]
fn chat_bindings_follow_renames_and_deletes() {
    for (i, script) in section("bindings").iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(dir.path().join("t.db"), false).unwrap();
        db.exec(
            "CREATE TABLE note_chat_bindings (workspace_id TEXT NOT NULL, note_path TEXT NOT NULL, \
             task_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workspace_id, note_path))",
        )
        .unwrap();
        for (j, step) in script.as_array().unwrap().iter().enumerate() {
            let args = strings(&step["args"]);
            let (ws, a) = (&args[0], args.get(1).map_or("", String::as_str));
            let b = args.get(2).map_or("", String::as_str);
            let result = match s(&step["call"]) {
                "bind" => {
                    note_chat::bind(&db, ws, a, b, s(&step["now"])).unwrap();
                    Value::Null
                }
                "get" => json!(note_chat::get(&db, ws, a).unwrap().as_ref().map(row)),
                "list" => Value::Object(
                    note_chat::list(&db, ws)
                        .unwrap()
                        .iter()
                        .map(|b| (b.note_path.clone(), row(b)))
                        .collect(),
                ),
                "unbind" => json!(note_chat::unbind(&db, ws, a).unwrap()),
                "unbindByTask" => json!(note_chat::unbind_task(&db, ws, a).unwrap()),
                "renamePath" => json!(note_chat::rename_path(&db, ws, a, b).unwrap()),
                "renamePrefix" => json!(note_chat::rename_folder(&db, ws, a, b).unwrap()),
                "deletePrefix" => json!(note_chat::delete_folder(&db, ws, a).unwrap()),
                other => panic!("unknown call {other}"),
            };
            assert_eq!(result, step["result"], "script {i} step {j}: {step}");
        }
    }
}

// ── Search ───────────────────────────────────────────────────────────────────

/// The part of the search service coc keeps: subscriptions by scope.
#[derive(Default)]
struct Host {
    scopes: SearchScopes,
    next_watch: u64,
    watch_of: HashMap<u32, u64>,
    trace: Vec<Value>,
}

impl Host {
    fn scope_of(&self, watch: &Value) -> Option<u32> {
        self.watch_of.iter().find(|(_, w)| json!(w) == *watch).map(|(scope, _)| *scope)
    }

    fn closed(&mut self, scopes: Vec<u32>) {
        for scope in scopes {
            let watch = self.watch_of.remove(&scope).unwrap();
            self.trace.push(json!(["unwatch", watch]));
        }
    }

    fn refresh(&mut self, watch: &Value, refresh: Option<Refresh>) {
        let files = match refresh {
            None => return,
            Some(Refresh::Full) => Value::Null,
            Some(Refresh::Files(files)) if files.len() > 900 => json!({ "count": files.len() }),
            Some(Refresh::Files(files)) => json!(files),
        };
        self.trace.push(json!(["refresh", watch, files]));
    }

    fn search(&mut self, scope: &Value, fail_watch: bool) -> Value {
        let opened = match self.scopes.open(Scope {
            workspace_id: s(&scope["workspaceId"]).to_owned(),
            root_id: s(&scope["rootId"]).to_owned(),
            absolute_path: s(&scope["absolutePath"]).to_owned(),
            is_default: scope["isDefault"] == json!(true),
            is_task_derived: scope["isTaskDerived"] == json!(true),
        }) {
            Ok(opened) => opened,
            Err(error) => return json!(error),
        };
        self.closed(opened.closed.into_iter().collect());
        if opened.created && fail_watch {
            self.scopes.close(opened.scope);
            return json!("watch failed");
        }
        if opened.created {
            self.next_watch += 1;
            self.watch_of.insert(opened.scope, self.next_watch);
            let ws = &scope["workspaceId"];
            self.trace.push(json!(["watch", self.next_watch, ws, opened.absolute_path]));
        }
        Value::Null
    }
}

#[test]
#[cfg(unix)] // the recorded roots are POSIX paths
fn search_scopes_refresh_as_the_service_did() {
    for (i, script) in section("search").iter().enumerate() {
        let mut host = Host::default();
        for (j, step) in script.as_array().unwrap().iter().enumerate() {
            host.trace.clear();
            let ws = step["ws"].as_str().unwrap_or_default();
            let root = step["root"].as_str().unwrap_or_default();
            let mut result = Value::Null;
            match s(&step["op"]) {
                "search" => result = host.search(&step["scope"], step["failWatch"] == json!(true)),
                "changed" => {
                    let paths = match step["paths"]["count"].as_u64() {
                        Some(count) => (0..count).map(|n| format!("{n}.md")).collect(),
                        None => strings(&step["paths"]),
                    };
                    if let Some(scope) = host.scope_of(&step["watch"]) {
                        let next =
                            host.scopes.changed(scope, &paths, step["rescan"] == json!(true));
                        host.refresh(&step["watch"], next);
                    }
                }
                "finish" => {
                    if let Some(scope) = host.scope_of(&step["watch"]) {
                        let next = host.scopes.refreshed(scope, step["failed"] == json!(true));
                        host.refresh(&step["watch"], next);
                    }
                }
                "evictRoot" => {
                    let closed = host.scopes.evict_root(ws, root);
                    host.closed(closed);
                }
                "evictWorkspace" => {
                    let closed = host.scopes.evict_workspace(ws);
                    host.closed(closed);
                }
                "activateWorkspace" => host.scopes.activate_workspace(ws),
                op @ ("reconcileWorkspaceRoots" | "reconcileConfiguredRoots") => {
                    let configured_only = op == "reconcileConfiguredRoots";
                    let roots = strings(&step["roots"]);
                    let closed = host.scopes.reconcile_roots(ws, &roots, configured_only);
                    host.closed(closed);
                }
                "dispose" => {
                    let closed = host.scopes.dispose();
                    host.closed(closed);
                }
                "has" => result = json!(host.scopes.has(ws, root)),
                other => panic!("unknown op {other}"),
            }
            assert_eq!(result, step["result"], "script {i} step {j}: {step}");
            assert_eq!(
                sorted(&host.trace),
                sorted(step["trace"].as_array().unwrap()),
                "script {i} step {j}: {step}"
            );
        }
    }
}

/// Which of several closed watches ends first does not matter.
fn sorted(trace: &[Value]) -> Vec<String> {
    let mut lines: Vec<String> = trace.iter().map(Value::to_string).collect();
    if trace.iter().all(|t| t[0] == "unwatch") {
        lines.sort();
    }
    lines
}

// ── Comments files and attachments on disk ───────────────────────────────────

#[cfg(unix)]
mod on_disk {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;

    use coc_native_core::notes_files::attachments::{attachment_file, save_attachment};
    use coc_native_core::notes_files::comments::{
        change_note_comments, read_note_comments, CommentsText,
    };
    use coc_native_core::notes_files::{Failure, Refusal, RootRequest};
    use regex::Regex;

    use super::*;

    fn all_files(dir: &Path, into: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                all_files(&entry.path(), into);
            } else if kind.is_file() {
                let text = String::from_utf8(fs::read(entry.path()).unwrap()).unwrap();
                into.insert(entry.path().to_string_lossy().into_owned(), text);
            }
        }
    }

    fn outcome<T>(result: Result<T, Failure>, show: impl Fn(T) -> Value) -> Value {
        match result {
            Ok(v) => json!({ "value": show(v) }),
            Err(Failure::Refused(Refusal { error, status_code })) => {
                json!({ "error": error, "statusCode": status_code })
            }
            Err(Failure::Io(message)) => json!({ "failed": message }),
        }
    }

    /// The note's path check follows its links, so it runs under the note's
    /// lock: while a save holds it, the note may be mid-replace, and Windows
    /// then names the replaced file outside the collection.
    #[test]
    fn a_note_is_checked_for_its_comments_under_its_lock() {
        let temp = tempfile::tempdir().unwrap();
        let temp = std::fs::canonicalize(temp.path()).unwrap();
        let home = temp.to_str().unwrap();
        let root = temp.join("repo/docs");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(temp.join("data/repos/ws")).unwrap();
        let outside = temp.join("outside.md");
        std::fs::write(&outside, "outside\n").unwrap();
        let note = root.join("note.md");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &note);
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&outside, &note);
        if linked.is_err() {
            return;
        }
        let request = RootRequest {
            data_dir: temp.join("data").to_str().unwrap().to_owned(),
            workspace_id: "ws".into(),
            workspace_root: Some(temp.join("repo").to_str().unwrap().to_owned()),
            root: Some("docs".into()),
            additional_roots: Some(vec!["docs".into()]),
        };
        let lock = coc_native_core::notes_fs::lock_note_paths(&[note.as_path()]);
        let read = std::thread::scope(|scope| {
            let running = scope.spawn(|| read_note_comments(&request, home, "note.md"));
            // Time for a check that doesn't wait for the lock to run and refuse.
            std::thread::sleep(std::time::Duration::from_millis(200));
            assert!(!running.is_finished(), "it did not wait for the note's lock");
            std::fs::remove_file(&note).unwrap();
            std::fs::write(&note, "inside\n").unwrap();
            drop(lock);
            running.join().unwrap()
        });
        assert!(
            matches!(read, Ok(CommentsText::Comments(ref comments)) if comments.is_empty()),
            "{:?}",
            read.err()
        );
    }

    #[test]
    fn comments_added_at_once_are_all_kept() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().to_str().unwrap();
        let request = RootRequest {
            data_dir: temp.path().join("data").to_str().unwrap().to_owned(),
            workspace_id: "ws".into(),
            workspace_root: Some(temp.path().join("repo").to_str().unwrap().to_owned()),
            root: None,
            additional_roots: None,
        };
        fs::create_dir_all(temp.path().join("data/repos/ws/notes")).unwrap();
        std::thread::scope(|scope| {
            for n in 0..20 {
                let request = &request;
                scope.spawn(move || {
                    let comment = js(&serde_json::json!({ "id": format!("c{n}") }));
                    let added = change_note_comments(request, home, "busy.md", |mut comments| {
                        comments.push(comment);
                        (Some(comments), ())
                    });
                    assert!(matches!(added, Ok(Ok(()))));
                });
            }
        });
        let Ok(CommentsText::Comments(comments)) = read_note_comments(&request, home, "busy.md")
        else {
            panic!("the comments file is not readable");
        };
        assert_eq!(comments.len(), 20);
    }

    #[test]
    fn comments_and_attachments_land_where_they_did() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let layout = &GOLDEN["layout"];
        for dir in strings(&layout["dirs"]) {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        for (name, text) in layout["files"].as_object().unwrap() {
            let file = base.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, s(text)).unwrap();
        }
        for (link, target) in layout["links"].as_object().unwrap() {
            let link = base.join(link);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(base.join(s(target)), link).unwrap();
        }
        let base = base.to_string_lossy().into_owned();
        let home = format!("{base}/home");
        let real = |v: &Value| s(v).replace("<base>", &base);
        let uuid = Regex::new("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}").unwrap();
        let hide = |v: Value| -> Value {
            let text = v.to_string().replace(&base, "<base>");
            serde_json::from_str(&uuid.replace_all(&text, "<uuid>")).unwrap()
        };
        // Ids are replaced first, as the recorder did, so a second attachment
        // with the same extension and text does not count as written.
        let snapshot = || {
            let mut files = BTreeMap::new();
            all_files(Path::new(&base), &mut files);
            let named = |(name, text): (String, String)| {
                (uuid.replace_all(&name, "<uuid>").into_owned(), text)
            };
            files.into_iter().map(named).collect::<BTreeMap<_, _>>()
        };
        let written = |before: BTreeMap<String, String>| -> Vec<Value> {
            snapshot()
                .into_iter()
                .filter(|(name, text)| before.get(name) != Some(text) && !name.ends_with(".lock"))
                .map(|(name, text)| json!({ "name": name, "text": text }))
                .collect()
        };
        let comment = json!({
            "id": "c1", "comment": "hi", "nested": { "z": 1, "a": ["é", "\u{2028}", 1.5] },
            "empty": {}, "none": [],
        });
        let comment = JsJson::parse(
            r#"{"id":"c1","comment":"hi","nested":{"z":1,"a":["é","\u2028",1.5]},"empty":{},"none":[]}"#,
        )
        .inspect(|parsed| assert_eq!(value(parsed), comment))
        .unwrap();

        for (i, record) in section("files").iter().enumerate() {
            let root = match s(&record["call"]) {
                "check" => Some("nope".to_owned()),
                _ => record["root"].as_str().map(str::to_owned),
            };
            let request = RootRequest {
                data_dir: format!("{base}/data"),
                workspace_id: "ws".to_owned(),
                workspace_root: Some(format!("{base}/repo")),
                root,
                additional_roots: Some(strings(&GOLDEN["additionalRoots"])),
            };
            let mut got = match s(&record["call"]) {
                "read" => {
                    let path = real(&record["path"]);
                    match read_note_comments(&request, &home, &path) {
                        // V8's own error text; the wrapper's test covers it.
                        Ok(CommentsText::Invalid(_)) => {
                            assert!(record["result"]["failed"].is_string(), "{record}");
                            continue;
                        }
                        read => outcome(read, |c| match c {
                            CommentsText::Comments(list) => value(&JsJson::Arr(list)),
                            CommentsText::Invalid(_) => unreachable!(),
                        }),
                    }
                }
                "write" => {
                    let before = snapshot();
                    let path = real(&record["path"]);
                    let comments = vec![comment.clone()];
                    let done =
                        change_note_comments(&request, &home, &path, |_| (Some(comments), ()));
                    let mut got = outcome(done, |_| Value::Null);
                    got["written"] = json!(written(before));
                    got
                }
                "save" => {
                    let before = snapshot();
                    let data = vec![b'x'; record["size"].as_u64().unwrap() as usize];
                    let mut got = outcome(
                        save_attachment(&request, s(&record["name"]), &data),
                        |a| json!({ "path": a.path, "rootId": a.root_id }),
                    );
                    got["written"] = json!(written(before));
                    got
                }
                "check" => {
                    let data = vec![0; record["size"].as_f64().unwrap() as usize];
                    outcome(save_attachment(&request, s(&record["name"]), &data), |_| Value::Null)
                }
                "raw" => outcome(
                    attachment_file(&request, &real(&record["path"])).map_err(Failure::Refused),
                    |path| json!(path),
                ),
                other => panic!("unknown call {other}"),
            };
            got = hide(got);
            assert_eq!(got, record["result"], "record {i}: {} {}", record["call"], record["path"]);
        }
    }
}
