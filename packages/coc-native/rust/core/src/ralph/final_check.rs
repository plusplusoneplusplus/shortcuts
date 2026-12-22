//! The final-check result parser, its progress section, and the decision
//! after a final check (was `portable/final-check-result-parser.ts` and
//! `portable/final-check-decision.ts`).

use serde::Deserialize;
use serde_json::Value;

use super::json::Js;
use super::prompts::build_final_check_repair_prompt;
use super::text::{
    extract_json_object_string, js_trim, normalize_newlines, parse_json, try_parse_json,
    FENCED_JSON,
};
use super::JsonErrorText;
use crate::devtunnel::js::number_string;

const MARKER: &str = "RALPH_FINAL_CHECK_RESULT";

#[derive(Clone, Debug, PartialEq)]
pub struct Gap {
    pub id: String,
    pub title: String,
    pub evidence: String,
    pub recommended_action: String,
    pub validation: Option<String>,
}

/// A parsed `RALPH_FINAL_CHECK_RESULT`: status `clean`, `gaps`, `invalid` or `unparseable`.
#[derive(Clone, Debug, PartialEq)]
pub struct FinalCheckResult {
    pub status: &'static str,
    pub has_gaps: bool,
    pub summary: String,
    pub gaps: Vec<Gap>,
    pub gap_fix_goal: Option<String>,
    pub goal_synthesized: bool,
    pub error: Option<String>,
}

impl FinalCheckResult {
    fn unparseable(error: impl Into<String>) -> Self {
        FinalCheckResult {
            status: "unparseable",
            has_gaps: false,
            summary: String::new(),
            gaps: Vec::new(),
            gap_fix_goal: None,
            goal_synthesized: false,
            error: Some(error.into()),
        }
    }

    fn failed(&self) -> bool {
        self.status == "unparseable" || self.status == "invalid"
    }

    pub fn to_js(&self) -> Js {
        let gaps = Js::Arr(
            self.gaps
                .iter()
                .map(|gap| {
                    let mut entries = vec![
                        ("id", Js::str(gap.id.clone())),
                        ("title", Js::str(gap.title.clone())),
                        ("evidence", Js::str(gap.evidence.clone())),
                        ("recommendedAction", Js::str(gap.recommended_action.clone())),
                    ];
                    if let Some(validation) = &gap.validation {
                        entries.push(("validation", Js::str(validation.clone())));
                    }
                    Js::obj(entries)
                })
                .collect(),
        );
        let mut entries = vec![
            ("status", Js::str(self.status)),
            ("hasGaps", Js::Bool(self.has_gaps)),
            ("summary", Js::str(self.summary.clone())),
            ("gaps", gaps),
        ];
        if let Some(goal) = &self.gap_fix_goal {
            entries.push(("gapFixGoal", Js::str(goal.clone())));
        }
        if self.goal_synthesized {
            entries.push(("goalSynthesized", Js::Bool(true)));
        }
        if let Some(error) = &self.error {
            entries.push(("error", Js::str(error.clone())));
        }
        Js::obj(entries)
    }
}

/// Extract and validate the `RALPH_FINAL_CHECK_RESULT` block of a checker response.
pub fn parse_final_check_result(response: &str, json_error: JsonErrorText<'_>) -> FinalCheckResult {
    let text = normalize_newlines(response);
    let Some(marker) = text.find(MARKER) else {
        return FinalCheckResult::unparseable(
            "Response does not contain RALPH_FINAL_CHECK_RESULT marker",
        );
    };
    // The marker may sit only inside the JSON block: try fenced blocks whose
    // `marker` field matches before "everything after the marker text".
    for m in FENCED_JSON.find_iter(&text) {
        let body = m.group(1).map_or("", |r| &text[r]);
        if let Some(parsed) = try_parse_json(js_trim(body)) {
            if parsed
                .as_object()
                .is_some_and(|o| o.get("marker").and_then(Value::as_str) == Some(MARKER))
            {
                return validate(&parsed);
            }
        }
    }
    let Some(raw) = extract_json_object_string(&text[marker + MARKER.len()..]) else {
        return FinalCheckResult::unparseable(
            "No JSON block found after RALPH_FINAL_CHECK_RESULT marker",
        );
    };
    match parse_json(&raw, json_error) {
        Ok(parsed) => validate(&parsed),
        Err(message) => FinalCheckResult::unparseable(format!("Malformed JSON: {message}")),
    }
}

fn validate(parsed: &Value) -> FinalCheckResult {
    let Some(obj) = parsed.as_object() else {
        return FinalCheckResult::unparseable("JSON root must be an object");
    };
    if obj.get("marker").and_then(Value::as_str) != Some(MARKER) {
        return FinalCheckResult::unparseable(format!(
            r#"JSON "marker" field must equal "{MARKER}""#
        ));
    }
    let Some(has_gaps) = obj.get("hasGaps").and_then(Value::as_bool) else {
        return FinalCheckResult::unparseable(r#""hasGaps" field must be a boolean"#);
    };
    let summary = obj.get("summary").and_then(Value::as_str).unwrap_or("").to_owned();
    let gaps: Vec<Gap> = obj
        .get("gaps")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(normalize_gap).collect())
        .unwrap_or_default();
    let raw_goal = obj.get("gapFixGoal").and_then(Value::as_str).map(js_trim).unwrap_or("");
    let base = FinalCheckResult {
        status: "invalid",
        has_gaps,
        summary,
        gaps,
        gap_fix_goal: None,
        goal_synthesized: false,
        error: None,
    };
    if !has_gaps && !base.gaps.is_empty() {
        return FinalCheckResult {
            error: Some(
                "Contradictory result: hasGaps is false but gaps array is non-empty".into(),
            ),
            ..base
        };
    }
    if has_gaps && base.gaps.is_empty() {
        return FinalCheckResult {
            error: Some("Contradictory result: hasGaps is true but gaps array is empty".into()),
            ..base
        };
    }
    if !has_gaps {
        return FinalCheckResult { status: "clean", ..base };
    }
    let (goal, synthesized) = if raw_goal.is_empty() {
        let list: Vec<String> =
            base.gaps.iter().map(|g| format!("- {}: {}", g.title, g.evidence)).collect();
        (
            format!(
                "Fix only the following gaps found by the final checker. Preserve all completed behavior. Rerun required validation and emit RALPH_COMPLETE only when each gap is resolved.\n\nGaps:\n{}",
                list.join("\n")
            ),
            true,
        )
    } else {
        (raw_goal.to_owned(), false)
    };
    FinalCheckResult {
        status: "gaps",
        gap_fix_goal: Some(goal),
        goal_synthesized: synthesized,
        ..base
    }
}

fn normalize_gap(raw: &Value) -> Option<Gap> {
    let obj = raw.as_object()?;
    let text = |key: &str, fallback: &str| {
        obj.get(key).and_then(Value::as_str).unwrap_or(fallback).to_owned()
    };
    Some(Gap {
        id: text("id", "GAP-?"),
        title: text("title", "(untitled)"),
        evidence: text("evidence", ""),
        recommended_action: text("recommendedAction", ""),
        validation: obj.get("validation").and_then(Value::as_str).map(str::to_owned),
    })
}

/// The progress.md section recording one final check.
pub fn format_final_check_progress_section(
    check_index: f64,
    loop_index: f64,
    result: &FinalCheckResult,
    timestamp: &str,
    repair_requested: bool,
) -> String {
    let check = number_string(check_index);
    let loop_line = format!("Loop: {}", number_string(loop_index));
    let error_line =
        || result.error.as_deref().filter(|e| !e.is_empty()).map(|e| format!("Error: {e}"));
    let lines: Vec<String> = if result.failed() && repair_requested {
        let mut lines = vec![
            "---".to_owned(),
            format!("## Final Check {check} - RESULT FORMAT REPAIR REQUESTED - {timestamp}"),
            loop_line,
            String::new(),
            "The final-check task completed but produced no parseable RALPH_FINAL_CHECK_RESULT block.".into(),
            "Requesting one follow-up turn that re-emits the result block from the findings already reported.".into(),
        ];
        lines.extend(error_line());
        lines
    } else if result.failed() {
        let mut lines = vec![
            "---".to_owned(),
            format!("## Final Check {check} - FAILED - {timestamp}"),
            loop_line,
            String::new(),
            "The final-check task completed but produced no parseable RALPH_FINAL_CHECK_RESULT block.".into(),
            "Automation stopped. Manual review required.".into(),
        ];
        lines.extend(error_line());
        lines
    } else if !result.has_gaps {
        vec![
            "---".to_owned(),
            format!("## Final Check {check} - CLEAN - {timestamp}"),
            loop_line,
            String::new(),
            result.summary.clone(),
        ]
    } else {
        let gap_lines: Vec<String> = result
            .gaps
            .iter()
            .map(|gap| {
                let validation = gap
                    .validation
                    .as_deref()
                    .filter(|v| !v.is_empty())
                    .map(|v| format!("\n  Validation: `{v}`"))
                    .unwrap_or_default();
                format!(
                    "- **{}**: {}\n  Evidence: {}\n  Action: {}{validation}",
                    gap.id, gap.title, gap.evidence, gap.recommended_action
                )
            })
            .collect();
        vec![
            "---".to_owned(),
            format!("## Final Check {check} - GAPS - {timestamp}"),
            loop_line,
            String::new(),
            result.summary.clone(),
            String::new(),
            format!("### Gaps ({})", result.gaps.len()),
            gap_lines.join("\n"),
            String::new(),
            "### Gap-fix goal".into(),
            result.gap_fix_goal.clone().unwrap_or_else(|| "*(synthesized)*".into()),
        ]
    };
    lines.join("\n")
}

/// One earlier final-check record, as far as the decision reads it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriorCheck {
    pub check_index: Option<Value>,
    pub started_at: Option<Value>,
    pub gap_loop_started: Option<Value>,
    pub repair_attempted: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub final_checks: Option<Vec<PriorCheck>>,
}

/// Inputs of [`decide_ralph_final_check_actions`]; `now_iso` is the clock.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalCheckDecisionInput {
    pub response_text: String,
    pub task_id: String,
    pub process_id: String,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub check_index: f64,
    pub loop_index: f64,
    pub source_iteration: f64,
    pub max_gap_fix_loops: f64,
    pub session: Option<SessionSnapshot>,
    pub started_at: Option<String>,
    pub now_iso: String,
}

fn prior_checks(input: &FinalCheckDecisionInput) -> &[PriorCheck] {
    input.session.as_ref().and_then(|s| s.final_checks.as_deref()).unwrap_or(&[])
}

fn is_check(check: &PriorCheck, index: f64) -> bool {
    check.check_index.as_ref().and_then(Value::as_f64) == Some(index)
}

/// Gap-fix loops already started in this session.
pub fn count_started_gap_fix_loops(checks: &[PriorCheck]) -> usize {
    checks.iter().filter(|c| c.gap_loop_started == Some(Value::Bool(true))).count()
}

/// The actions after a final check: append the section, upsert the record,
/// then finish, request one format repair, or start a gap-fix loop.
pub fn decide_ralph_final_check_actions(
    input: &FinalCheckDecisionInput,
    json_error: JsonErrorText<'_>,
) -> Js {
    let result = parse_final_check_result(&input.response_text, json_error);
    let now = input.now_iso.as_str();
    let section = |repair| {
        format_final_check_progress_section(
            input.check_index,
            input.loop_index,
            &result,
            now,
            repair,
        )
    };
    let progress_section = section(false);
    let checks = prior_checks(input);
    let existing = count_started_gap_fix_loops(checks) as f64;
    let started_at = match &input.started_at {
        Some(s) => Js::str(s.clone()),
        None => checks
            .iter()
            .find(|c| is_check(c, input.check_index))
            .and_then(|c| c.started_at.as_ref())
            .filter(|v| !v.is_null())
            .map_or_else(|| Js::str(now), Js::from_value),
    };

    let base: Vec<(&str, Js)> = vec![
        ("workspaceId", Js::opt_str(input.workspace_id.as_deref())),
        ("sessionId", Js::opt_str(input.session_id.as_deref())),
        ("adapterContext", Js::Undef),
        ("checkIndex", Js::Num(input.check_index)),
        ("loopIndex", Js::Num(input.loop_index)),
        ("sourceIteration", Js::Num(input.source_iteration)),
        ("taskId", Js::str(input.task_id.clone())),
        ("processId", Js::str(input.process_id.clone())),
    ];
    let action = |kind: &str, rest: Vec<(&str, Js)>| {
        let mut entries = vec![("type", Js::str(kind))];
        entries.extend(base.iter().cloned());
        entries.extend(rest);
        Js::obj(entries)
    };
    let record = |status: &str, rest: Vec<(&str, Js)>| {
        let mut entries = vec![
            ("status", Js::str(status)),
            ("loopIndex", Js::Num(input.loop_index)),
            ("sourceIteration", Js::Num(input.source_iteration)),
            ("taskId", Js::str(input.task_id.clone())),
            ("processId", Js::str(input.process_id.clone())),
            ("startedAt", started_at.clone()),
            ("completedAt", Js::str(now)),
        ];
        entries.extend(rest);
        Js::obj(entries)
    };
    let broadcast = |reason: &str| {
        action(
            "broadcastSessionComplete",
            vec![("totalIterations", Js::Num(input.source_iteration)), ("reason", Js::str(reason))],
        )
    };
    let decision = |progress_section: String, actions: Vec<Js>| {
        Js::obj(vec![
            ("result", result.to_js()),
            ("progressSection", Js::str(progress_section)),
            ("existingGapFixLoops", Js::Num(existing)),
            ("maxGapFixLoops", Js::Num(input.max_gap_fix_loops)),
            ("actions", Js::Arr(actions)),
        ])
    };

    if result.failed() {
        // A failed check knows nothing about gaps: no hasGaps/gapCount here.
        let failure_record = record("failed", vec![]);
        let failure_section = section(false);
        let repaired = checks.iter().any(|c| {
            is_check(c, input.check_index) && c.repair_attempted == Some(Value::Bool(true))
        });
        if repaired {
            return decision(
                failure_section.clone(),
                vec![
                    action("appendFinalCheckSection", vec![("section", Js::str(failure_section))]),
                    action("upsertFinalCheckRecord", vec![("record", failure_record)]),
                    broadcast("final-check-failed"),
                ],
            );
        }
        let repair_section = section(true);
        let mut repair = vec![(
            "repairPrompt",
            Js::str(build_final_check_repair_prompt(result.error.as_deref())),
        )];
        if let Some(error) = result.error.as_deref().filter(|e| !e.is_empty()) {
            repair.push(("parseError", Js::str(error)));
        }
        repair.extend([
            (
                "pendingRecord",
                record("running", vec![])
                    .spread(vec![("completedAt", Js::Undef), ("repairAttempted", Js::Bool(true))]),
            ),
            ("failureRecord", failure_record.spread(vec![("repairAttempted", Js::Bool(true))])),
            ("failureSection", Js::str(failure_section)),
            ("failureReason", Js::str("final-check-failed")),
        ]);
        return decision(
            repair_section.clone(),
            vec![
                action("appendFinalCheckSection", vec![("section", Js::str(repair_section))]),
                action("requestFinalCheckRepair", repair),
            ],
        );
    }

    let mut actions = vec![action(
        "appendFinalCheckSection",
        vec![("section", Js::str(progress_section.clone()))],
    )];
    let gap_count = Js::Num(result.gaps.len() as f64);
    if !result.has_gaps || result.gaps.is_empty() {
        actions.push(action(
            "upsertFinalCheckRecord",
            vec![(
                "record",
                record(
                    "completed",
                    vec![
                        ("hasGaps", Js::Bool(false)),
                        ("gapCount", Js::Num(0.0)),
                        ("gapLoopStarted", Js::Bool(false)),
                    ],
                ),
            )],
        ));
        actions.push(broadcast("signal"));
        return decision(progress_section, actions);
    }

    if existing >= input.max_gap_fix_loops {
        actions.push(action(
            "upsertFinalCheckRecord",
            vec![(
                "record",
                record(
                    "completed",
                    vec![
                        ("hasGaps", Js::Bool(true)),
                        ("gapCount", gap_count),
                        ("gapLoopStarted", Js::Bool(false)),
                        ("capReached", Js::Bool(true)),
                    ],
                ),
            )],
        ));
        actions.push(broadcast("cap"));
        return decision(progress_section, actions);
    }

    let synthesized = result.goal_synthesized;
    actions.push(action(
        "startGapFixLoop",
        vec![
            ("gapFixGoal", Js::str(result.gap_fix_goal.clone().unwrap_or_default())),
            ("gapCount", gap_count.clone()),
            ("goalSynthesized", Js::Bool(synthesized)),
            ("existingGapFixLoops", Js::Num(existing)),
            ("maxGapFixLoops", Js::Num(input.max_gap_fix_loops)),
            ("startFailureReason", Js::str("final-check-gap-loop-start-failed")),
            ("enqueueFailureReason", Js::str("final-check-gap-enqueue-failed")),
            (
                "failureRecord",
                record(
                    "completed",
                    vec![
                        ("hasGaps", Js::Bool(true)),
                        ("gapCount", gap_count.clone()),
                        ("gapLoopStarted", Js::Bool(false)),
                        ("goalSynthesized", Js::Bool(synthesized)),
                    ],
                ),
            ),
            (
                "successRecordBase",
                record(
                    "completed",
                    vec![
                        ("hasGaps", Js::Bool(true)),
                        ("gapCount", gap_count),
                        ("gapLoopStarted", Js::Bool(true)),
                        ("goalSynthesized", if synthesized { Js::Bool(true) } else { Js::Undef }),
                    ],
                ),
            ),
        ],
    ));
    decision(progress_section, actions)
}
