//! The decision after one Ralph iteration (was `portable/iteration-decision.ts`).

use serde::Deserialize;

use super::classifier::classify_ralph_progress_stagnation;
use super::json::Js;
use super::needs_input::{parse_ralph_needs_input, NeedsInput};
use super::progress::ProgressSection;
use super::signal::parse_ralph_signal;
use super::JsonErrorText;
use crate::devtunnel::js::number_string;

/// Inputs of [`decide_ralph_iteration_actions`].
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IterationDecisionInput {
    pub response_text: String,
    pub task_id: String,
    pub process_id: String,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub original_goal: Option<String>,
    pub current_iteration: Option<f64>,
    pub max_iterations: Option<f64>,
    pub recent_progress_sections: Option<Vec<ProgressSection>>,
    pub iteration_start_ms: Option<f64>,
}

fn terminal_reason(signal: &str, manual_only: bool) -> &'static str {
    if manual_only {
        "MANUAL_VERIFICATION_ONLY"
    } else if signal == "RALPH_COMPLETE" {
        "RALPH_COMPLETE"
    } else if signal == "NONE" {
        "NO_SIGNAL"
    } else {
        "CAP_REACHED"
    }
}

fn completion_reason(terminal: &str) -> &'static str {
    match terminal {
        "RALPH_COMPLETE" => "signal",
        "MANUAL_VERIFICATION_ONLY" => "manual-verification-only",
        _ => "cap",
    }
}

/// The decisive journal signal written for this iteration (last match wins);
/// `RALPH_NEEDS_INPUT` is never recovered, its payload must be in the response.
fn recover_signal_from_journal(sections: Option<&[ProgressSection]>, current: f64) -> String {
    let mut recovered = "NONE".to_owned();
    for section in sections.unwrap_or(&[]) {
        if section.iteration == current
            && section.signal != "NONE"
            && section.signal != "RALPH_NEEDS_INPUT"
        {
            recovered = section.signal.clone();
        }
    }
    recovered
}

/// Record the iteration, then continue, wait for input, run the final check,
/// or complete the session.
pub fn decide_ralph_iteration_actions(
    input: &IterationDecisionInput,
    json_error: JsonErrorText<'_>,
) -> Js {
    let parsed = parse_ralph_signal(&input.response_text);
    let progress = parsed.progress;
    let current = input.current_iteration.unwrap_or(1.0);
    let max = input.max_iterations.unwrap_or(20.0);
    let sections = input.recent_progress_sections.as_deref();
    let classification = classify_ralph_progress_stagnation(&progress, sections);
    let workspace = || Js::opt_str(input.workspace_id.as_deref());
    let session = || Js::opt_str(input.session_id.as_deref());

    let record = |signal: &str,
                  should_continue: bool,
                  terminal: Option<&str>,
                  source: &str,
                  with_terminal: bool| {
        let mut entries = vec![
            ("type", Js::str("recordIteration")),
            ("workspaceId", workspace()),
            ("sessionId", session()),
            ("adapterContext", Js::Undef),
            ("iteration", Js::Num(current)),
            ("maxIterations", Js::Num(max)),
            ("signal", Js::str(signal)),
            ("progressBody", Js::str(progress.clone())),
            ("taskId", Js::str(input.task_id.clone())),
            ("processId", Js::str(input.process_id.clone())),
            ("shouldContinue", Js::Bool(should_continue)),
            ("originalGoal", Js::opt_str(input.original_goal.as_deref())),
        ];
        if with_terminal {
            entries.push(("terminalReason", Js::opt_str(terminal)));
        }
        entries.push(("iterationStartMs", Js::opt_num(input.iteration_start_ms)));
        entries.push(("signalSource", Js::str(source)));
        Js::obj(entries)
    };

    // A valid question block wins over any other token; a malformed one falls
    // through to the ordinary NEXT/COMPLETE/NONE handling.
    if let NeedsInput::Ok(request) = parse_ralph_needs_input(&input.response_text, json_error) {
        let await_input = Js::obj(vec![
            ("type", Js::str("awaitInput")),
            ("workspaceId", workspace()),
            ("sessionId", session()),
            ("adapterContext", Js::Undef),
            ("iteration", Js::Num(current)),
            ("taskId", Js::str(input.task_id.clone())),
            ("processId", Js::str(input.process_id.clone())),
            ("request", request.clone()),
        ]);
        return Js::obj(vec![
            ("signal", Js::str("RALPH_NEEDS_INPUT")),
            ("progress", Js::str(progress.clone())),
            ("currentIteration", Js::Num(current)),
            ("maxIterations", Js::Num(max)),
            ("shouldContinue", Js::Bool(false)),
            ("progressClassification", Js::str(classification)),
            ("inputRequest", request),
            (
                "actions",
                Js::Arr(vec![
                    record("RALPH_NEEDS_INPUT", false, None, "response", false),
                    await_input,
                ]),
            ),
        ]);
    }

    // Without an inline token, recover the signal from this iteration's journal
    // section; an inline token stays authoritative even when they disagree.
    let inline = parsed.signal;
    let recovered = if inline == "NONE" {
        recover_signal_from_journal(sections, current)
    } else {
        "NONE".into()
    };
    let signal = if inline != "NONE" { inline.to_owned() } else { recovered.clone() };
    let source = if inline == "NONE" && recovered != "NONE" { "journal" } else { "response" };
    let manual_only = signal == "RALPH_NEXT" && classification == "manualVerificationOnly";
    let should_continue = signal == "RALPH_NEXT" && current < max && !manual_only;
    let effective_session = input.session_id.clone().unwrap_or_else(|| input.process_id.clone());

    if should_continue {
        let next = current + 1.0;
        let suffix = match input.session_id.as_deref() {
            Some(id) if !id.is_empty() => format!(" ({id})"),
            _ => String::new(),
        };
        let enqueue = Js::obj(vec![
            ("type", Js::str("enqueueNextIteration")),
            ("workspaceId", workspace()),
            ("sessionId", Js::str(effective_session.clone())),
            ("adapterContext", Js::Undef),
            ("iteration", Js::Num(next)),
            ("maxIterations", Js::Num(max)),
            ("originalGoal", Js::str(input.original_goal.clone().unwrap_or_default())),
            ("continuationOfSessionId", Js::str(effective_session)),
            ("displayName", Js::str(format!("Ralph iteration {}{suffix}", number_string(next)))),
        ]);
        return Js::obj(vec![
            ("signal", Js::str(signal.clone())),
            ("progress", Js::str(progress.clone())),
            ("currentIteration", Js::Num(current)),
            ("maxIterations", Js::Num(max)),
            ("shouldContinue", Js::Bool(true)),
            ("progressClassification", Js::str(classification)),
            ("actions", Js::Arr(vec![record(&signal, true, None, source, true), enqueue])),
        ]);
    }

    let terminal = terminal_reason(&signal, manual_only);
    let completion = completion_reason(terminal);
    let mut actions = vec![
        record(&signal, false, Some(terminal), source, true),
        Js::obj(vec![
            ("type", Js::str("surfaceTerminalReason")),
            ("workspaceId", workspace()),
            ("sessionId", session()),
            ("adapterContext", Js::Undef),
            ("iteration", Js::Num(current)),
            ("signal", Js::str(signal.clone())),
            ("terminalReason", Js::str(terminal)),
            ("completionReason", Js::str(completion)),
            ("signalSource", Js::str(source)),
        ]),
    ];
    if signal == "RALPH_COMPLETE" || terminal == "MANUAL_VERIFICATION_ONLY" {
        actions.push(Js::obj(vec![
            ("type", Js::str("enqueueFinalCheck")),
            ("workspaceId", workspace()),
            ("sessionId", session()),
            ("adapterContext", Js::Undef),
            ("sourceIteration", Js::Num(current)),
            ("maxIterations", Js::Num(max)),
            ("originalGoal", Js::str(input.original_goal.clone().unwrap_or_default())),
            ("continuationOfSessionId", Js::str(effective_session)),
            ("terminalReason", Js::str(terminal)),
            ("completionReason", Js::str(completion)),
        ]));
    } else {
        actions.push(Js::obj(vec![
            ("type", Js::str("completeSession")),
            ("workspaceId", workspace()),
            ("sessionId", session()),
            ("adapterContext", Js::Undef),
            ("processId", Js::str(input.process_id.clone())),
            ("totalIterations", Js::Num(current)),
            ("terminalReason", Js::str(terminal)),
            ("completionReason", Js::str("cap")),
        ]));
    }
    Js::obj(vec![
        ("signal", Js::str(signal.clone())),
        ("progress", Js::str(progress)),
        ("currentIteration", Js::Num(current)),
        ("maxIterations", Js::Num(max)),
        ("shouldContinue", Js::Bool(false)),
        ("terminalReason", Js::str(terminal)),
        ("completionReason", Js::str(completion)),
        ("progressClassification", Js::str(classification)),
        ("actions", Js::Arr(actions)),
    ])
}
