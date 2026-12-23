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

// ----------------------------------------------------------------------------
// `fixtures/executor_decisions/turn-golden.json`: the pre-port TypeScript of
// coc's chat-turn-context-builder, process-lifecycle-runner and
// title-generator (`generate-turn-golden.cjs`).
// ----------------------------------------------------------------------------

mod turn {
    use coc_native_core::executors::process_lifecycle as lifecycle;
    use coc_native_core::executors::title;
    use coc_native_core::executors::turn_context as ctx;
    use serde_json::{json, Value};

    fn golden() -> Value {
        serde_json::from_str(include_str!("fixtures/executor_decisions/turn-golden.json")).unwrap()
    }

    fn opt(value: &Value) -> Option<&Value> {
        (!value.is_null()).then_some(value)
    }

    #[test]
    fn guidance_matches_the_typescript() {
        let golden = golden();
        let names: Vec<&str> =
            golden["guidance"].as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(names.len(), ctx::GUIDANCE.len());
        for (name, text) in ctx::GUIDANCE {
            assert_eq!(golden["guidance"][name], json!(text), "{name}");
        }
    }

    fn extensions(value: &Value) -> Vec<ctx::CanvasExtension<'_>> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|e| ctx::CanvasExtension {
                extension_key: e["extensionKey"].as_str().unwrap(),
                description: e["description"].as_str(),
            })
            .collect()
    }

    #[test]
    fn turn_text_matches_the_typescript() {
        let golden = golden();
        for case in golden["toolGuidance"].as_array().unwrap() {
            let i = &case["input"];
            let tools: Vec<String> = i["toolNames"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t.as_str().unwrap().to_owned())
                .collect();
            let ext = opt(&i["canvasExtensions"]).map(extensions);
            let (guidance, prefix) = ctx::turn_text(&ctx::TurnText {
                base_guidance: i["baseGuidance"].as_str().unwrap(),
                canvas_extensions: ext.as_deref(),
                orchestrator: i["orchestrator"] == true,
                project_chat: i["projectChat"] == true,
                project_thread: i["projectThread"] == true,
                tool_names: &tools,
                orchestrator_guidance: i["orchestratorGuidance"].as_str().unwrap(),
                thread_resolve_tool_name: i["threadResolveToolName"].as_str().unwrap(),
                thread_resolve_guidance: i["threadResolveGuidance"].as_str().unwrap(),
                project_threads_digest: i["projectThreadsDigest"].as_str().unwrap(),
                browser_prompt: i["browserPrompt"].as_str().unwrap(),
            });
            assert_eq!(json!(guidance), case["out"]["toolGuidance"], "{i}");
            assert_eq!(json!(prefix), case["out"]["browserPrompt"], "{i}");
        }
        for case in golden["canvasCatalog"].as_array().unwrap() {
            assert_eq!(
                json!(ctx::canvas_catalog(&extensions(&case["extensions"]))),
                case["out"],
                "{case}"
            );
        }
    }

    #[test]
    fn browser_mode_matches_the_typescript() {
        let golden = golden();
        for case in golden["browserRequested"].as_array().unwrap() {
            let query = case["query"].as_str().unwrap_or("");
            assert_eq!(json!(ctx::browser_mode_requested(query)), case["out"], "{case}");
        }
        for case in golden["browserPrompt"].as_array().unwrap() {
            assert_eq!(
                json!(ctx::browser_mode_prompt(case["guidance"].as_str())),
                case["out"],
                "{case}"
            );
        }
    }

    #[test]
    fn digest_decision_matches_the_typescript() {
        let golden = golden();
        for case in golden["digest"].as_array().unwrap() {
            let state = (case["state"] != "__undefined__").then_some(&case["state"]);
            let out = ctx::project_threads_digest_full(
                state.and_then(opt),
                case["sessionCarriesHistory"] == true,
                case["turns"].as_array().unwrap(),
                opt(&case["compaction"]),
            );
            assert_eq!(json!(out), case["out"], "{case}");
        }
    }

    #[test]
    fn plan_files_match_the_typescript() {
        let golden = golden();
        for case in golden["planFile"].as_array().unwrap() {
            let calls: Vec<Value> = case["turns"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|turn| turn["timeline"].as_array().cloned().unwrap_or_default())
                .filter(|item| item["type"] == "tool-complete" && item["toolCall"].is_object())
                .map(|item| item["toolCall"].clone())
                .collect();
            assert_eq!(json!(lifecycle::scan_for_plan_file(&calls)), case["out"], "{case}");
        }
        for case in golden["planFilePath"].as_array().unwrap() {
            assert_eq!(
                json!(lifecycle::as_plan_file_path(opt(&case["value"]))),
                case["out"],
                "{case}"
            );
        }
        assert_eq!(json!(lifecycle::as_plan_file_path(None)), golden["planFilePathUndefined"]);
    }

    #[test]
    fn settlement_and_tokens_match_the_typescript() {
        let golden = golden();
        for case in golden["tokenUpdates"].as_array().unwrap() {
            let out = lifecycle::token_updates(Some(&case["current"]), opt(&case["tokenUsage"]));
            assert_eq!(Value::Object(out), case["out"], "{case}");
        }
        for case in golden["settled"].as_array().unwrap() {
            let outcome = if case["outcome"] == "success" {
                lifecycle::Outcome::Success
            } else {
                lifecycle::Outcome::Failure
            };
            let out = lifecycle::settled_status(
                outcome,
                case["status"].as_str(),
                case["cancelRequested"] == true,
            );
            assert_eq!(json!(out), case["out"], "{case}");
        }
        assert_eq!(golden["terminalStatuses"], json!(lifecycle::TERMINAL_STATUSES));
    }

    #[test]
    fn dream_ids_and_follow_up_errors_match_the_typescript() {
        let golden = golden();
        for case in golden["dream"].as_array().unwrap() {
            let result = &case["result"];
            let processes = if result.is_object() { opt(&result["processes"]) } else { None };
            let ids = lifecycle::dream_process_ids(case["metadata"].get("dream"), processes);
            let out = ids.map(|(analyzer, critic)| {
                let mut metadata = case["metadata"].clone();
                let dream = metadata["dream"].as_object_mut().unwrap();
                if let Some(a) = analyzer {
                    dream.insert("analyzerProcessId".into(), json!(a));
                }
                if let Some(c) = critic {
                    dream.insert("criticProcessId".into(), json!(c));
                }
                metadata
            });
            assert_eq!(json!(out), case["out"], "{case}");
        }
        for case in golden["followUpFailure"].as_array().unwrap() {
            let p = &case["process"];
            let out = lifecycle::follow_up_failure(p["status"].as_str(), p.get("error"));
            assert_eq!(json!(out), case["out"], "{case}");
        }
    }

    #[test]
    fn title_policy_matches_the_typescript() {
        let golden = golden();
        for case in golden["titlePolicy"].as_array().unwrap() {
            let policy =
                title::title_generation_policy(case["provider"].as_str().unwrap()).unwrap();
            assert_eq!(json!(policy.provider), case["titleProvider"], "{case}");
            let mut out = json!({ "model": policy.model });
            if let Some(effort) = policy.reasoning_effort {
                out["reasoningEffort"] = json!(effort);
            }
            assert_eq!(out, case["out"], "{case}");
        }
        assert_eq!(title::title_generation_policy("other"), None);
        for case in golden["titleModelMismatch"].as_array().unwrap() {
            let out = title::title_model_mismatch(
                case["effectiveModel"].as_str(),
                case["expected"].as_str().unwrap(),
            );
            assert_eq!(json!(out), case["out"], "{case}");
        }
    }
}
