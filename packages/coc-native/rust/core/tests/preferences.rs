//! Replays `fixtures/preferences/golden.json` (what coc's TypeScript
//! preferences code answered) against `preferences`. Expected values are
//! `JSON.stringify` text, so key order is compared exactly.

use std::fs;

use coc_native_core::preferences::{
    apply_global_preferences_patch, apply_repo_preferences_patch,
    normalize_global_preferences_for_read, read_global_preferences, read_preferences,
    read_repo_preferences, resolve_default_model, validate_global_preferences,
    validate_per_repo_preferences, write_preferences, write_repo_preferences, ToolPolicy, Val,
};
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/preferences/golden.json")).unwrap()
}

fn policy(g: &Value, name: &str) -> ToolPolicy {
    let p = &g["policies"][name];
    let list = |k: &str| -> Vec<String> {
        p[k].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
    };
    ToolPolicy {
        removed_llm_tools: list("removedLlmTools"),
        non_gateable_llm_tools: list("nonGateableLlmTools"),
        default_approval_required_llm_tools: list("defaultApprovalRequiredLlmTools"),
        max_additional_notes_roots: p["maxAdditionalNotesRoots"].as_u64().unwrap() as usize,
    }
}

/// A golden `text(value)`: `undefined` or JSON text.
fn input(text: &Value) -> Option<Val> {
    match text.as_str().unwrap() {
        "undefined" => None,
        t => Some(Val::parse(t).unwrap()),
    }
}

fn out(v: &Val) -> String {
    v.stringify().unwrap_or_else(|| "undefined".into())
}

fn cases<'a>(g: &'a Value, key: &str) -> &'a Vec<Value> {
    let list = g[key].as_array().unwrap();
    assert!(!list.is_empty(), "{key} has no cases");
    list
}

#[test]
fn validate_repo() {
    let g = golden();
    for c in cases(&g, "validateRepo") {
        let raw = input(&c["input"]).unwrap_or(Val::Undef);
        let got = validate_per_repo_preferences(&raw, &policy(&g, c["policy"].as_str().unwrap()));
        assert_eq!(out(&got), c["output"].as_str().unwrap(), "input {}", c["input"]);
    }
}

#[test]
fn validate_global() {
    let g = golden();
    for c in cases(&g, "validateGlobal") {
        let raw = input(&c["input"]).unwrap_or(Val::Undef);
        assert_eq!(
            out(&validate_global_preferences(&raw)),
            c["output"].as_str().unwrap(),
            "input {}",
            c["input"]
        );
    }
    for c in cases(&g, "normalizeGlobal") {
        let raw = input(&c["input"]).unwrap();
        assert_eq!(
            out(&normalize_global_preferences_for_read(&raw)),
            c["output"].as_str().unwrap(),
            "input {}",
            c["input"]
        );
    }
}

#[test]
fn merge_repo() {
    let g = golden();
    for c in cases(&g, "mergeRepo") {
        let existing = input(&c["existing"]);
        let patch = input(&c["patch"]).unwrap_or(Val::Undef);
        let r = apply_repo_preferences_patch(
            existing.as_ref(),
            &patch,
            &policy(&g, c["policy"].as_str().unwrap()),
        );
        let label = format!("{} + {}", c["existing"], c["patch"]);
        assert_eq!(out(&r.preferences), c["preferences"].as_str().unwrap(), "{label}");
        assert_eq!(out(&r.patch), c["returnedPatch"].as_str().unwrap(), "patch of {label}");
    }
}

#[test]
fn merge_global() {
    let g = golden();
    for c in cases(&g, "mergeGlobal") {
        let existing = input(&c["existing"]);
        let patch = input(&c["patch"]).unwrap_or(Val::Undef);
        let r = apply_global_preferences_patch(existing.as_ref(), &patch);
        let label = format!("{} + {}", c["existing"], c["patch"]);
        assert_eq!(out(&r.preferences), c["preferences"].as_str().unwrap(), "{label}");
        assert_eq!(out(&r.patch), c["returnedPatch"].as_str().unwrap(), "patch of {label}");
    }
}

#[test]
fn files() {
    let g = golden();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for (n, c) in cases(&g, "readGlobal").iter().enumerate() {
        let file = root.join(format!("g{n}")).join("preferences.json");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        if let Some(text) = c["file"].as_str() {
            fs::write(&file, text).unwrap();
        }
        let path = file.to_str().unwrap();
        assert_eq!(
            out(&read_preferences(path)),
            c["preferences"].as_str().unwrap(),
            "file {}",
            c["file"]
        );
        assert_eq!(
            out(&read_global_preferences(path)),
            c["global"].as_str().unwrap(),
            "file {}",
            c["file"]
        );
    }
    let modes = [
        None,
        Some("task"),
        Some("ask"),
        Some("note"),
        Some("schedule"),
        Some("followUp"),
        Some("memory"),
        Some("quickAsk"),
    ];
    for (n, c) in cases(&g, "readRepo").iter().enumerate() {
        let file = root.join(format!("r{n}")).join("repos").join("ws").join("preferences.json");
        if let Some(text) = c["file"].as_str() {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text).unwrap();
        }
        let p = policy(&g, c["policy"].as_str().unwrap());
        let prefs = read_repo_preferences(file.to_str().unwrap(), &p);
        assert_eq!(out(&prefs), c["preferences"].as_str().unwrap(), "file {}", c["file"]);
        let models: Vec<Value> = modes
            .iter()
            .map(|m| resolve_default_model(&prefs, *m).map_or(Value::Null, Value::String))
            .collect();
        assert_eq!(&Value::Array(models), &c["defaultModel"], "file {}", c["file"]);
    }
    for (n, c) in cases(&g, "writeGlobal").iter().enumerate() {
        let file = root.join(format!("wg{n}")).join("nested").join("preferences.json");
        write_preferences(file.to_str().unwrap(), &input(&c["data"]).unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            c["file"].as_str().unwrap(),
            "data {}",
            c["data"]
        );
        assert!(!file.with_extension("json.tmp").exists());
    }
    for (n, c) in cases(&g, "writeRepo").iter().enumerate() {
        let file = root.join(format!("wr{n}")).join("repos").join("ws").join("preferences.json");
        let p = policy(&g, c["policy"].as_str().unwrap());
        let written =
            write_repo_preferences(file.to_str().unwrap(), &input(&c["data"]).unwrap(), &p)
                .unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert_eq!(text, c["file"].as_str().unwrap(), "data {}", c["data"]);
        assert_eq!(written.pretty().unwrap(), text);
    }
}

#[test]
fn write_errors_read_like_node() {
    let tmp = tempfile::tempdir().unwrap();
    let blocker = tmp.path().join("blocker");
    fs::write(&blocker, "x").unwrap();
    let file = blocker.join("preferences.json");
    let err = write_preferences(file.to_str().unwrap(), &Val::empty_obj()).unwrap_err();
    assert!(err.starts_with("EEXIST") || err.starts_with("ENOTDIR"), "{err}");
}
