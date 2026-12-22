//! Replays `fixtures/executor_prompts/golden.json` (what coc's pre-port
//! TypeScript executor prompt helpers answered) against `core::executors`.

use std::fs;
use std::path::PathBuf;

use coc_native_core::executors::{self, system_message};
use serde_json::{Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/executor_prompts/golden.json")).unwrap()
}

/// A temp root holding the golden's files, canonical as the generator's.
fn seeded_root(golden: &Value) -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
    let root = root.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(root);
    for file in golden["files"].as_array().unwrap() {
        let mut path = PathBuf::from(&root);
        for seg in file["path"].as_array().unwrap() {
            path.push(seg.as_str().unwrap());
        }
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, file["text"].as_str().unwrap()).unwrap();
    }
    (dir, root)
}

fn map_strings(value: &Value, f: &dyn Fn(&str) -> String) -> Value {
    match value {
        Value::String(s) => Value::String(f(s)),
        Value::Array(items) => Value::Array(items.iter().map(|v| map_strings(v, f)).collect()),
        Value::Object(map) => Value::Object(
            map.iter().map(|(k, v)| (k.clone(), map_strings(v, f))).collect::<Map<_, _>>(),
        ),
        other => other.clone(),
    }
}

fn subst(value: &Value, root: &str) -> Value {
    map_strings(value, &|s| s.replace("<root>", root))
}

fn scrub(value: &Value, root: &str) -> Value {
    map_strings(value, &|s| s.replace(root, "<root>").replace('\\', "/"))
}

#[test]
fn operations_match_the_typescript() {
    let golden = golden();
    let (_dir, root) = seeded_root(&golden);
    let mut failures = Vec::new();
    let cases = golden["cases"].as_array().unwrap();
    for case in cases {
        let op = case["op"].as_str().unwrap();
        let args = subst(case.get("wire").unwrap_or(&case["args"]), &root);
        let out = executors::call(op, &args).unwrap().map(|v| scrub(&v, &root));
        if out.as_ref() != case.get("out") {
            failures.push(format!(
                "{op} {}\n  expected {:?}\n  actual   {:?}",
                case["args"],
                case.get("out"),
                out
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases differ:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}

fn system_out(content: Option<String>, root: &str) -> Option<Value> {
    content.map(|c| scrub(&serde_json::json!({ "mode": "append", "content": c }), root))
}

#[test]
fn system_messages_match_the_typescript() {
    let golden = golden();
    let (_dir, root) = seeded_root(&golden);
    for case in golden["systemMessage"].as_array().unwrap() {
        let ops = subst(&case["ops"], &root);
        let out = system_out(system_message::build(ops.as_array().unwrap()), &root);
        assert_eq!(out.as_ref(), case.get("out"), "calls {}", case["calls"]);
    }
    for case in golden["chatTurnSystemMessage"].as_array().unwrap() {
        let input = subst(&case["input"], &root);
        let ops = system_message::chat_turn_ops(Some(&input));
        let out = system_out(system_message::build(&ops), &root);
        assert_eq!(out.as_ref(), case.get("out"), "input {}", case["input"]);
    }
}

#[test]
fn constants_match_the_typescript() {
    let golden = golden();
    let constants = executors::constants();
    for (name, value) in golden["constants"].as_object().unwrap() {
        assert_eq!(&constants[name], value, "{name}");
    }
}
