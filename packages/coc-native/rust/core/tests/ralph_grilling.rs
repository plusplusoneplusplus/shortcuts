//! Replays `fixtures/ralph_grilling/golden.json` (what coc's pre-port
//! TypeScript `grilling-state.ts` did, files on disk included) against
//! `core::ralph::grilling`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use coc_native_core::forge_skills::node_path;
use coc_native_core::ralph::grilling::{self, GrillingError};
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store::{self, StoreErrorKind};
use serde_json::{json, Value};

const GOAL: &str = "<root>/repos/ws-1/notes/Plans/ralph-abc.goal.md";

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/ralph_grilling/golden.json")).unwrap()
}

fn temp_root() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let canonical = fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
    let canonical = canonical.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(canonical);
    (dir, canonical)
}

fn esc(text: &str) -> String {
    let quoted = serde_json::to_string(text).unwrap();
    quoted[1..quoted.len() - 1].to_owned()
}

fn goal_file(root: &str) -> String {
    node_path::join(&[root, "repos", "ws-1", "notes", "Plans", "ralph-abc.goal.md"])
}

/// The generator's `subst`: `<root>` and the goal path as this host spells them.
fn subst(text: &str, root: &str, json: bool) -> String {
    let e = |v: &str| if json { esc(v) } else { v.to_owned() };
    text.replace(GOAL, &e(&goal_file(root))).replace("<root>", &e(root))
}

/// Windows spells `<root>/...` paths with (possibly JSON-escaped) backslashes;
/// only those runs are normalised, so `\\n` escapes elsewhere survive.
fn slash_root_paths(text: &str) -> String {
    let run = regex::Regex::new(r#"<root>[^"\s',)}\]]*"#).unwrap();
    run.replace_all(text, |m: &regex::Captures| m[0].replace("\\\\", "/").replace('\\', "/"))
        .into_owned()
}

/// The generator's `scrub`, plus temp-file UUIDs masked.
fn scrub(text: &str, root: &str) -> String {
    let goal = goal_file(root);
    let out = text
        .replace(&esc(&goal), GOAL)
        .replace(&goal, GOAL)
        .replace(&esc(root), "<root>")
        .replace(root, "<root>");
    // The golden was recorded on POSIX: Windows spells the same paths with
    // backslashes, and prompts spell the root with forward slashes.
    let out = if cfg!(windows) {
        slash_root_paths(&out.replace(&root.replace('\\', "/"), "<root>"))
    } else {
        out
    };
    mask_uuids(&out)
}

fn mask_uuids(text: &str) -> String {
    let re =
        regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
    re.replace_all(text, "<uuid>").into_owned()
}

fn seed(root: &str, files: &Value) {
    for file in files.as_array().unwrap() {
        let mut path = PathBuf::from(root);
        for seg in file["path"].as_array().unwrap() {
            path.push(seg.as_str().unwrap());
        }
        if file.get("dir").is_some() {
            fs::create_dir_all(&path).unwrap();
            continue;
        }
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let json = path.extension().is_some_and(|e| e == "json");
        fs::write(&path, subst(file["text"].as_str().unwrap(), root, json)).unwrap();
    }
}

fn snapshot(root: &str, masked: bool) -> BTreeMap<String, Value> {
    fn walk(
        dir: &Path,
        segs: &mut Vec<String>,
        out: &mut BTreeMap<String, Value>,
        root: &str,
        masked: bool,
    ) {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            // Not in the recording: it came with the second server process.
            .filter(|name| name != "ralph-sessions.lock")
            .collect();
        names.sort();
        for name in names {
            let path = dir.join(&name);
            segs.push(name.clone());
            let rel = segs.join("/");
            if path.is_dir() {
                out.insert(format!("{rel}/"), Value::Null);
                walk(&path, segs, out, root, masked);
            } else if masked && (rel.ends_with("session.json") || rel.ends_with("progress.md")) {
                out.insert(rel, json!("<written>"));
            } else {
                out.insert(rel, json!(scrub(&fs::read_to_string(&path).unwrap(), root)));
            }
            segs.pop();
        }
    }
    let mut out = BTreeMap::new();
    walk(Path::new(root), &mut Vec::new(), &mut out, root, masked);
    out
}

fn expected_after(case: &Value) -> BTreeMap<String, Value> {
    case["after"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().map_or(Value::Null, |s| json!(mask_uuids(s)))))
        .collect()
}

/// Checks a failure against the recorded `{ name, message, code? }`.
fn check_error(name: &str, error: &GrillingError, expected: &Value, root: &str) {
    match error {
        GrillingError::Json(_) => assert_eq!(expected["name"], "SyntaxError", "{name}"),
        GrillingError::Zod(text) => {
            assert_eq!(expected["name"], "ZodError", "{name}");
            assert_eq!(expected["message"], json!(text), "{name}");
        }
        GrillingError::Store(store) => {
            assert_eq!(expected["name"], "Error", "{name}");
            if cfg!(windows)
                && expected["code"] == "EISDIR"
                && matches!(&store.kind, StoreErrorKind::Fs(code) if code == "EPERM")
            {
                // Windows reports renaming onto a directory as EPERM (so did Node's fs).
                return;
            }
            assert_eq!(
                json!(scrub(&store.message, root)),
                json!(mask_uuids(expected["message"].as_str().unwrap())),
                "{name}"
            );
            match &store.kind {
                StoreErrorKind::Fs(code) => assert_eq!(expected["code"], json!(code), "{name}"),
                _ => assert!(expected.get("code").is_none(), "{name}"),
            }
        }
    }
}

fn js(value: &Value, root: &str) -> Js {
    Js::parse_with_undefined(&subst(&value.to_string(), root, true)).unwrap()
}

#[test]
fn pure_text_rules_match_the_typescript() {
    let g = golden();
    for case in g["pure"]["valid"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(json!(grilling::is_valid_goal(text)), case["result"], "valid {text:?}");
    }
    for case in g["pure"]["revision"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(json!(grilling::goal_revision(text)), case["result"], "revision {text:?}");
    }
    for case in g["pure"]["extract"].as_array().unwrap() {
        let text = case["text"].as_str();
        assert_eq!(json!(grilling::extract_goal_spec(text)), case["result"], "extract {text:?}");
    }
}

#[test]
fn goal_paths_match_the_typescript() {
    let (_dir, root) = temp_root();
    for case in golden()["goalPath"].as_array().unwrap() {
        let (ws, sid) = (case["ws"].as_str().unwrap(), case["sid"].as_str().unwrap());
        match grilling::goal_path(&root, ws, sid) {
            Ok(path) => {
                let mut parts = vec![root.as_str()];
                parts
                    .extend(case["result"].as_array().unwrap().iter().map(|s| s.as_str().unwrap()));
                assert_eq!(path, node_path::join(&parts), "{ws} {sid}");
            }
            Err(error) => check_error(sid, &error, &case["error"], &root),
        }
    }
}

#[test]
fn store_operations_match_the_typescript() {
    for case in golden()["store"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (_dir, root) = temp_root();
        seed(&root, &case["files"]);
        let mut op = js(&case["op"], &root);
        // The wrapper sends `ws`/`sid` for reads and the state otherwise.
        if !op.prop("state").is_nullish() {
            op.remove("ws");
        }
        match grilling::run(&root, &op) {
            Ok(result) => {
                assert!(case.get("error").is_none(), "{name}: expected an error");
                let rendered = if matches!(result, Js::Undef) {
                    Value::Null
                } else {
                    json!(scrub(&result.to_json(), &root))
                };
                assert_eq!(rendered, case["result"], "{name}");
            }
            Err(error) => check_error(name, &error, &case["error"], &root),
        }
        assert_eq!(snapshot(&root, false), expected_after(case), "{name}: files");
    }
}

/// The process view the wrapper sends: id, status, pendingAskUser as a flag, turns.
fn process_view(process: &Value, root: &str) -> Js {
    let mut view = js(process, root);
    let pending = view.prop("pendingAskUser").truthy();
    view.set("pendingAskUser", Js::Bool(pending));
    view
}

#[test]
fn reconcile_matches_the_typescript() {
    for case in golden()["reconcile"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (_dir, root) = temp_root();
        seed(&root, &case["files"]);
        let op = Js::obj(vec![
            ("op", Js::str("reconcile")),
            ("ws", Js::str("ws-1")),
            ("sid", Js::str("ralph-abc")),
            ("process", process_view(&case["process"], &root)),
        ]);
        match grilling::run(&root, &op) {
            Ok(result) => {
                assert!(case.get("error").is_none(), "{name}: expected an error");
                let state = result.prop("state");
                let state = if matches!(state, Js::Undef) {
                    Value::Null
                } else {
                    json!(scrub(&state.to_json(), &root))
                };
                assert_eq!(state, case["result"], "{name}: state");
                let patch = result.prop("patch");
                let patch = if patch.is_nullish() {
                    Value::Null
                } else {
                    json!(scrub(&patch.to_json(), &root))
                };
                assert_eq!(patch, case["patch"], "{name}: patch");
            }
            Err(error) => check_error(name, &error, &case["error"], &root),
        }
        assert_eq!(snapshot(&root, false), expected_after(case), "{name}: files");
    }
}

#[test]
fn projection_matches_the_typescript() {
    for case in golden()["project"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (_dir, root) = temp_root();
        seed(&root, &case["files"]);
        let op = Js::obj(vec![
            ("op", Js::str("project")),
            ("ws", Js::str("ws-1")),
            ("sid", Js::str("ralph-abc")),
            ("process", process_view(&case["process"], &root)),
        ]);
        match grilling::run(&root, &op) {
            Ok(patch) => {
                assert!(case.get("error").is_none(), "{name}: expected an error");
                let patch = if patch.is_nullish() {
                    Value::Null
                } else {
                    json!(scrub(&patch.to_json(), &root))
                };
                assert_eq!(patch, case["patch"], "{name}");
            }
            Err(error) => check_error(name, &error, &case["error"], &root),
        }
        assert_eq!(snapshot(&root, false), expected_after(case), "{name}: files");
    }
}

#[test]
fn admission_matches_the_typescript() {
    for case in golden()["admit"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let (_dir, root) = temp_root();
        seed(&root, &case["files"]);
        let sid = case["sid"].as_str().unwrap();
        let process_id = format!("queue_{}", case["taskId"].as_str().unwrap());
        let op = Js::obj(vec![
            ("op", Js::str("admit")),
            ("ws", Js::str("ws-1")),
            ("sid", Js::str(sid)),
            ("processId", Js::str(process_id.as_str())),
        ]);
        match grilling::run(&root, &op) {
            Ok(result) => {
                assert!(case.get("error").is_none(), "{name}: expected an error");
                // What coc's glue does for a fresh session.
                if result.prop("fresh").truthy() {
                    let init = Js::obj(vec![
                        ("op", Js::str("initSession")),
                        ("ws", Js::str("ws-1")),
                        ("sid", Js::str(sid)),
                        (
                            "init",
                            Js::obj(vec![
                                ("originalGoal", Js::str("")),
                                ("phase", Js::str("grilling")),
                                ("maxIterations", Js::Num(10.0)),
                            ]),
                        ),
                    ]);
                    session_store::run(&root, &init, "2026-01-01T00:00:00.000Z").unwrap();
                    let state = Js::obj(vec![
                        ("workspaceId", Js::str("ws-1")),
                        ("sessionId", Js::str(sid)),
                        ("processId", Js::str(process_id.as_str())),
                    ]);
                    grilling::write(&root, &state).unwrap();
                }
                let prompt = format!("Build\n\n{}", result.prop("directive").js_string());
                assert_eq!(json!(scrub(&prompt, &root)), case["prompt"], "{name}");
            }
            Err(error) => check_error(name, &error, &case["error"], &root),
        }
        assert_eq!(snapshot(&root, true), expected_after(case), "{name}: files");
    }
}

#[test]
fn execution_owner_matches_the_typescript() {
    for case in golden()["owner"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        // The wrapper answers these two without crossing.
        if case["child"].get("sessionId").is_none() || case["withDataDir"] == json!(false) {
            continue;
        }
        let (_dir, root) = temp_root();
        seed(&root, &case["files"]);
        let op = Js::obj(vec![
            ("op", Js::str("executionOwner")),
            ("ws", Js::str(case["child"]["workspaceId"].as_str().unwrap())),
            ("sid", Js::str(case["child"]["sessionId"].as_str().unwrap())),
        ]);
        match grilling::run(&root, &op) {
            Ok(owner) => {
                assert!(case.get("error").is_none(), "{name}: expected an error");
                let owner =
                    if matches!(owner, Js::Undef) { Value::Null } else { json!(owner.to_json()) };
                assert_eq!(owner, case["result"], "{name}");
            }
            Err(error) => check_error(name, &error, &case["error"], &root),
        }
    }
}
