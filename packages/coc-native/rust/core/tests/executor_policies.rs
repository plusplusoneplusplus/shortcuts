//! Replays `fixtures/executor_policies/golden.json` (what coc's pre-port
//! TypeScript tool-call ledger, chat image policy, turn reasoning policy and
//! LLM tool approval gate answered) against `core::executors`.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use coc_native_core::executors::{chat_image, tool_approval, tool_ledger, turn_policy};
use coc_native_core::forge_skills::node_path;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/executor_policies/golden.json")).unwrap()
}

/// The golden with its key order (`serde_json::Value` sorts keys).
fn golden_ordered() -> Json {
    serde_json::from_str(include_str!("fixtures/executor_policies/golden.json")).unwrap()
}

/// `golden[section][index][key]`, key order kept.
fn ordered_at(section: &str, index: usize, key: &str) -> Json {
    golden_ordered().get(section).unwrap().as_array().unwrap()[index].get(key).unwrap().clone()
}

fn ordered(value: &Value) -> Json {
    serde_json::from_str(&value.to_string()).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

#[test]
fn ledger_matches_the_typescript() {
    let golden = golden();
    for (i, case) in golden["ledger"].as_array().unwrap().iter().enumerate() {
        let live = ordered(&case["live"]);
        let stored = (!case["stored"].is_null()).then(|| ordered(&case["stored"]));
        let exclude = (!case["excludeId"].is_null()).then(|| ordered(&case["excludeId"]));
        let out = tool_ledger::list(
            live.as_array().unwrap(),
            stored.as_ref().map(|s| s.as_array().unwrap()),
            exclude.as_ref(),
        );
        // Key order matters: callers stringify the entries.
        assert_eq!(
            Json::Arr(out).stringify(),
            ordered_at("ledger", i, "out").stringify(),
            "{case}"
        );
    }
}

#[test]
fn image_texts_and_checks_match_the_typescript() {
    let golden = golden();
    assert_eq!(
        chat_image::failure_text_json(),
        golden_ordered().get("failureText").unwrap().stringify()
    );
    for case in golden["imageIndexes"].as_array().unwrap() {
        let attachments = case["attachments"].as_array().unwrap();
        let indexes: Vec<u64> = attachments
            .iter()
            .enumerate()
            .filter(|(_, a)| {
                chat_image::is_image_attachment(&chat_image::AttachmentRef {
                    kind: a["type"].as_str(),
                    path: a["path"].as_str().unwrap(),
                })
            })
            .map(|(i, _)| i as u64)
            .collect();
        let expected: Vec<u64> =
            case["out"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(indexes, expected, "{case}");
    }
    for case in golden["copilotModel"].as_array().unwrap() {
        let model = case["model"].as_object().map(|m| {
            let mut fields = Vec::new();
            if let Some(id) = m.get("id") {
                fields.push(("id".to_owned(), ordered(id)));
            }
            if let Some(vision) =
                m.get("capabilities").and_then(|c| c.get("supports")).and_then(|s| s.get("vision"))
            {
                fields.push(("vision".to_owned(), ordered(vision)));
            }
            Json::Obj(fields)
        });
        let out = chat_image::copilot_model_failure(case["modelId"].as_str(), model.as_ref());
        assert_eq!(out, case["out"].as_str(), "{case}");
    }
}

fn list_tree(dir: &Path) -> Option<Vec<String>> {
    if !dir.exists() {
        return None;
    }
    fn walk(root: &Path, rel: &str, out: &mut Vec<String>) {
        let mut names: Vec<String> = fs::read_dir(root.join(rel))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        for name in names {
            let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if root.join(&r).is_dir() {
                out.push(format!("{r}/"));
                walk(root, &r, out);
            } else {
                out.push(r);
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    Some(out)
}

#[test]
fn attachment_cleanup_matches_the_typescript() {
    let golden = golden();
    let root = tempfile::tempdir().unwrap();
    let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
    for (i, case) in golden["cleanup"].as_array().unwrap().iter().enumerate() {
        let base = root.path().join(format!("t{i}"));
        let dir = base.join("upload");
        fs::create_dir_all(&dir).unwrap();
        fs::write(base.join("keep.png"), "x").unwrap();
        for file in strings(&case["files"]) {
            match file.strip_suffix('/') {
                Some(folder) => fs::create_dir_all(dir.join(folder)).unwrap(),
                None => fs::write(dir.join(&file), "x").unwrap(),
            }
        }
        if case["missing"] == Value::Bool(true) {
            fs::remove_dir_all(&dir).unwrap();
        }
        let dir_text = dir.to_string_lossy().into_owned();
        let paths: Vec<String> = strings(&case["attachments"])
            .iter()
            .map(|a| node_path::join(&[&dir_text, a]))
            .collect();
        let attachments: Vec<chat_image::AttachmentRef> = paths
            .iter()
            .map(|p| chat_image::AttachmentRef { kind: Some("file"), path: p })
            .collect();
        let images: Vec<Option<&str>> =
            case["images"].as_array().unwrap().iter().map(Value::as_str).collect();
        let temp_dir = if case["noTempDir"] == Value::Bool(true) { "" } else { &dir_text };
        let warned = chat_image::cleanup_temp_dir(&cwd, temp_dir, &attachments, &images);
        assert_eq!(warned, case["warned"].as_bool().unwrap(), "{case}");
        let remaining = list_tree(&base).map(Value::from).unwrap_or(Value::Null);
        assert_eq!(remaining, case["remaining"], "{case}");
    }
}

#[test]
fn turn_reasoning_matches_the_typescript() {
    let golden = golden();
    for (i, case) in golden["policy"].as_array().unwrap().iter().enumerate() {
        let input = &case["input"];
        let present = |key: &str| input.get(key).filter(|v| !v.is_null());
        let out = turn_policy::resolve_reasoning(&turn_policy::ReasoningInput {
            provider: input["provider"].as_str().unwrap(),
            model_id: input.get("modelId").and_then(Value::as_str),
            model: present("model"),
            requested_effort: input.get("requestedEffort").and_then(Value::as_str),
            chat_effort: None,
            lowest_effort: input["lowestEffort"] == Value::Bool(true),
            models: present("models"),
        });
        assert_eq!(out.to_json().stringify(), ordered_at("policy", i, "out").stringify(), "{case}");
    }
    for case in golden["persisted"].as_array().unwrap() {
        let models = Some(&case["models"]).filter(|m| !m.is_null());
        let out = turn_policy::persisted_effort(
            case["provider"].as_str().unwrap(),
            case["modelId"].as_str(),
            models,
        );
        assert_eq!(out, case["out"].as_str(), "{case}");
    }
}

#[test]
fn a_chat_keeps_its_own_effort() {
    let model = json!({ "id": "m", "supportedReasoningEfforts": ["low", "medium", "high"], "defaultReasoningEffort": "high" });
    let models = json!({ "providers": { "claude": { "reasoningEfforts": { "m": "medium" } } } });
    let run = |requested, chat, lowest, models| {
        let out = turn_policy::resolve_reasoning(&turn_policy::ReasoningInput {
            provider: "claude",
            model_id: Some("m"),
            model: Some(&model),
            requested_effort: requested,
            chat_effort: chat,
            lowest_effort: lowest,
            models,
        });
        let turn_policy::ReasoningOutcome::Selected { selection, warning, .. } = out else {
            panic!("{out:?}");
        };
        (selection.reasoning_effort.unwrap().as_str(), warning.is_some())
    };
    let saved = Some(&models);
    assert_eq!(run(Some("high"), Some("low"), false, saved), ("high", false));
    assert_eq!(run(None, Some("low"), false, saved), ("low", false));
    assert_eq!(run(None, None, false, saved), ("medium", false));
    assert_eq!(run(None, None, false, None), ("high", false));
    // One the model does not take gives way to the saved default.
    assert_eq!(run(None, Some("xhigh"), false, saved), ("medium", true));
    assert_eq!(run(None, Some("high"), true, saved), ("low", false));
}

#[test]
fn an_effort_is_left_out_when_nobody_picked_a_model() {
    let run_on = |provider, model_id, model: Option<Value>, requested, chat| {
        turn_policy::resolve_reasoning(&turn_policy::ReasoningInput {
            provider,
            model_id,
            model: model.as_ref(),
            requested_effort: requested,
            chat_effort: chat,
            lowest_effort: false,
            models: None,
        })
    };
    let run = |id, model, requested, chat| run_on("copilot", id, model, requested, chat);
    let effort = |out| match out {
        turn_policy::ReasoningOutcome::Selected { selection, warning, .. } => {
            Ok((selection.reasoning_effort.map(|e| e.as_str()), warning.is_some()))
        }
        turn_policy::ReasoningOutcome::Failed { message, .. } => Err(message),
    };
    let none = json!({ "id": "auto", "supportedReasoningEfforts": [] });
    let some = json!({ "id": "auto", "supportedReasoningEfforts": ["low", "high"] });
    for id in [None, Some(""), Some("auto")] {
        for (requested, chat) in [(Some("low"), None), (None, Some("low"))] {
            assert_eq!(effort(run(id, None, requested, chat)), Ok((None, true)));
            assert_eq!(effort(run(id, Some(none.clone()), requested, chat)), Ok((None, true)));
            assert_eq!(
                effort(run(id, Some(some.clone()), requested, chat)),
                Ok((Some("low"), false))
            );
        }
        assert!(effort(run(id, None, Some("huge"), None)).is_err());
    }
    for provider in ["codex", "claude", "opencode"] {
        assert_eq!(effort(run_on(provider, None, None, Some("low"), None)), Ok((None, true)));
        assert_eq!(effort(run_on(provider, None, None, None, Some("low"))), Ok((None, true)));
        assert!(effort(run_on(provider, Some("m"), None, Some("low"), None)).is_err());
    }
    // A model someone picked has to take it, and so does a known default.
    assert!(effort(run(Some("m"), Some(none.clone()), Some("low"), None)).is_err());
    assert!(effort(run_on("claude", None, Some(none), Some("low"), None)).is_err());
}

#[test]
fn approval_gate_rules_match_the_typescript() {
    let golden = golden();
    let constants = &golden["gateConstants"];
    assert_eq!(constants["LLM_TOOL_APPROVAL_ARGS_CAP"], tool_approval::ARGS_CAP);
    assert_eq!(constants["LLM_TOOL_DENIED_MESSAGE"], tool_approval::DENIED_MESSAGE);
    assert_eq!(
        constants["LLM_TOOL_UNATTENDED_DENIED_MESSAGE"],
        tool_approval::UNATTENDED_DENIED_MESSAGE
    );
    assert_eq!(
        constants["KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE"],
        tool_approval::KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE
    );
    for case in golden["gated"].as_array().unwrap() {
        let tools = strings(&case["tools"]);
        let gated: HashSet<String> =
            tool_approval::gated_tools(&strings(&case["approvalRequired"]), &tools)
                .into_iter()
                .collect();
        let wrapped: Vec<&String> = tools.iter().filter(|t| gated.contains(*t)).collect();
        assert_eq!(wrapped, strings(&case["gated"]).iter().collect::<Vec<_>>(), "{case}");
    }
    for case in golden["labels"].as_array().unwrap() {
        assert_eq!(
            tool_approval::label(case["tool"].as_str().unwrap()),
            case["label"].as_str().unwrap()
        );
    }
}
