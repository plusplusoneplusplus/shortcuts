//! Replays `fixtures/executor_decisions/golden.json` (what coc's pre-port
//! TypeScript conversation handoff, prompt-builder tool preferences and
//! skill-config resolver answered) against `core::executors`.

use coc_native_core::executors::{
    conversation_handoff as handoff, skill_sources, tool_preferences,
};
use serde_json::{json, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/executor_decisions/golden.json")).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

#[test]
fn handoff_matches_the_typescript() {
    let golden = golden();
    for case in golden["handoff"].as_array().unwrap() {
        let input = handoff::HandoffInput::from_json(&case["input"]);
        let out = handoff::build(&input);
        assert_eq!(out.as_deref(), case["out"].as_str(), "{}", case["input"]);
    }
}

#[test]
fn handoff_budgets_estimates_and_markers_match_the_typescript() {
    let golden = golden();
    for case in golden["handoffBudgets"].as_array().unwrap() {
        let out = handoff::token_budget(case["contextWindow"].as_f64(), case["extended"] == true);
        assert_eq!(out, case["out"].as_f64().unwrap(), "{case}");
    }
    for case in golden["handoffEstimates"].as_array().unwrap() {
        assert_eq!(
            handoff::estimate_tokens(case["text"].as_str().unwrap()),
            case["out"].as_f64().unwrap(),
            "{case}"
        );
    }
    for case in golden["handoffOmitted"].as_array().unwrap() {
        assert_eq!(handoff::omitted_history(case["text"].as_str()), case["out"] == true, "{case}");
    }
    let c = &golden["handoffConstants"];
    assert_eq!(c["MAX_HANDOFF_TOKENS"], json!(handoff::MAX_HANDOFF_TOKENS as u64));
    assert_eq!(
        c["HANDOFF_CONTEXT_WINDOW_FRACTION"],
        json!(handoff::HANDOFF_CONTEXT_WINDOW_FRACTION)
    );
    assert_eq!(
        c["UNKNOWN_WINDOW_HANDOFF_TOKENS"],
        json!(handoff::UNKNOWN_WINDOW_HANDOFF_TOKENS as u64)
    );
    assert_eq!(
        c["EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION"],
        json!(handoff::EXTENDED_HANDOFF_CONTEXT_WINDOW_FRACTION)
    );
    assert_eq!(
        c["EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS"],
        json!(handoff::EXTENDED_UNKNOWN_WINDOW_HANDOFF_TOKENS as u64)
    );
    assert_eq!(c["IMAGE_MARKER"], handoff::IMAGE_MARKER);
    assert_eq!(c["TRUNCATION_MARKER"], handoff::TRUNCATION_MARKER);
}

#[test]
fn tool_preferences_match_the_typescript() {
    let golden = golden();
    for case in golden["toolPreferences"].as_array().unwrap() {
        let addons: Vec<(Vec<String>, String)> = case["addons"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| (strings(&a[0]), a[1].as_str().unwrap().to_owned()))
            .collect();
        let refs: Vec<tool_preferences::Addon<'_>> = addons
            .iter()
            .map(|(names, suffix)| tool_preferences::Addon { tool_names: names, suffix })
            .collect();
        let disabled = (!case["disabled"].is_null()).then(|| strings(&case["disabled"]));
        let (masks, guidance) = tool_preferences::apply(&refs, disabled.as_deref());
        let tools: Vec<String> = addons
            .iter()
            .zip(&masks)
            .flat_map(|((names, _), mask)| {
                names.iter().zip(mask).filter(|(_, kept)| **kept).map(|(n, _)| n.clone())
            })
            .collect();
        assert_eq!(tools, strings(&case["tools"]), "{case}");
        assert_eq!(guidance, case["toolGuidance"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn ask_user_conflict_and_web_search_suffix_match_the_typescript() {
    let golden = golden();
    for case in golden["askUserConflict"].as_array().unwrap() {
        let tools = (!case["tools"].is_null()).then(|| strings(&case["tools"]));
        let out = tool_preferences::ask_user_conflict(tools.as_deref(), case["native"] == true);
        assert_eq!(out, case["error"].as_str(), "{case}");
    }
    assert_eq!(
        tool_preferences::web_search_guidance_suffix(),
        golden["webSearchSuffix"].as_str().unwrap()
    );
}

/// The disabled-skill half of the `resolveSkillConfig` scenarios: workspace
/// list, then the forwarded Global list or `preferences.json`.
#[test]
fn skill_disabled_lists_match_the_typescript() {
    let golden = golden();
    for case in golden["skillConfig"].as_array().unwrap() {
        let s = &case["scenario"];
        if s.get("unified").is_some() {
            continue;
        }
        let strict = s["strict"] == true;
        let ws: Option<Vec<Value>> =
            s.get("wsDisabled").and_then(Value::as_array).filter(|l| !l.is_empty()).cloned();
        let result: Result<Option<Vec<Value>>, String> = (|| {
            if let Some(forwarded) = s.get("forwarded") {
                return Ok(Some(skill_sources::merge_names(
                    ws.as_deref(),
                    forwarded.as_array().unwrap(),
                )));
            }
            let prefs = &s["prefs"];
            if prefs == "<none>" {
                return Ok(ws.clone());
            }
            // A string fixture is the file's raw text.
            let parsed = match prefs.as_str() {
                Some(text) => match serde_json::from_str::<Value>(text) {
                    Ok(v) => v,
                    Err(_) if !strict => return Ok(ws.clone()),
                    Err(e) => return Err(e.to_string()),
                },
                None => prefs.clone(),
            };
            let global =
                skill_sources::global_disabled_skills(&parsed, strict).map_err(str::to_owned)?;
            Ok(if global.is_empty() {
                ws.clone()
            } else {
                Some(skill_sources::merge_names(ws.as_deref(), &global))
            })
        })();
        match result {
            Ok(list) => {
                assert!(case["error"].is_null(), "{case}");
                assert_eq!(
                    list.map(Value::Array).unwrap_or(Value::Null),
                    case["disabledSkills"],
                    "{case}"
                );
            }
            // JSON.parse's own message stays in TypeScript.
            Err(_) => assert!(case["error"].is_string(), "{case}"),
        }
    }
}

/// The unified scenarios whose folders hold no skills answer the layers.
#[test]
fn unified_layers_match_the_typescript() {
    let golden = golden();
    let mut replayed = 0;
    for case in golden["skillConfig"].as_array().unwrap() {
        let Some(unified) = case["scenario"].get("unified") else { continue };
        if case["staged"] == true {
            continue;
        }
        let project = vec!["<root>/repo/.github/skills".to_owned()];
        let plugins: Vec<String> = strings(&unified["plugins"])
            .into_iter()
            .map(|p| match p.as_str() {
                "" => String::new(),
                "repo" => "<root>/repo/.github/skills".to_owned(),
                other => format!("<root>/{other}"),
            })
            .collect();
        let global = vec!["<root>/data/skills".to_owned(), "<bundled>".to_owned()];
        let layers = skill_sources::unified_layers(
            &project,
            &plugins,
            &global,
            unified.get("globalEnabled") != Some(&Value::Bool(false)),
        );
        assert_eq!(layers.unified_dirs, strings(&case["skillDirectories"]), "{case}");
        replayed += 1;
    }
    assert!(replayed >= 3);
}
