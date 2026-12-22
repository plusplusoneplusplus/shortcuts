//! N-API binding for the Ralph loop's pure logic (`core::ralph`):
//! progress journal grammar, prompts, result parsers and the iteration /
//! final-check decisions. `src/ralph.ts` wraps it.
//!
//! Structured inputs and results cross as JSON text so key order and the
//! `undefined` markers survive. `jsonError` is the host's `JSON.parse`
//! message for agent JSON serde rejected (the wording is the engine's).

use coc_native_core::ralph::{final_check, iteration, progress, prompts, submit};
use napi::bindgen_prelude::Function;
use napi::{Error, Result};
use napi_derive::napi;

fn input<T: coc_native_core::ralph::FromInputJson>(json: &str) -> Result<T> {
    T::from_input_json(json).map_err(Error::from_reason)
}

/// Runs `run` with a `JSON.parse` message callback backed by `json_error`.
fn with_json_error<T>(
    json_error: Function<'_, String, String>,
    run: impl FnOnce(&mut dyn FnMut(&str) -> String) -> T,
) -> Result<T> {
    let mut failure: Option<Error> = None;
    let mut callback = |raw: &str| match json_error.call(raw.to_owned()) {
        Ok(message) => message,
        Err(err) => {
            failure.get_or_insert(err);
            String::new()
        }
    };
    let value = run(&mut callback);
    match failure {
        Some(err) => Err(err),
        None => Ok(value),
    }
}

/// `parseProgressSections`: JSON array of `{ iteration, signal, timestamp, body }`.
#[napi]
pub fn ralph_parse_progress_sections(progress_md: String) -> String {
    let sections: Vec<_> =
        progress::parse_progress_sections(&progress_md).iter().map(|s| s.to_js()).collect();
    coc_native_core::ralph::json::Js::Arr(sections).to_json()
}

/// `formatProgressSection`.
#[napi]
pub fn ralph_format_progress_section(
    iteration: f64,
    signal: String,
    timestamp: String,
    body: Option<String>,
) -> String {
    progress::format_progress_section(iteration, &signal, &timestamp, body.as_deref())
}

/// `formatHumanInputSection`; `request_context` is the asking request's `context`.
#[napi]
pub fn ralph_format_human_input_section(
    input_json: String,
    request_context: Option<String>,
) -> Result<String> {
    let human: progress::HumanInput = input(&input_json)?;
    Ok(progress::format_human_input_section(&human, request_context.as_deref()))
}

/// `buildRalphIterationPrompt`.
#[napi]
pub fn ralph_build_iteration_prompt(input_json: String) -> Result<String> {
    Ok(prompts::build_ralph_iteration_prompt(&input(&input_json)?))
}

/// `buildFinalCheckPrompt`.
#[napi]
pub fn ralph_build_final_check_prompt(input_json: String) -> Result<String> {
    Ok(prompts::build_final_check_prompt(&input(&input_json)?))
}

/// `buildRalphSubmitPrompt`.
#[napi]
pub fn ralph_build_submit_prompt(input_json: String) -> Result<String> {
    Ok(prompts::build_ralph_submit_prompt(&input(&input_json)?))
}

/// `buildRalphSynthesisPrompt`.
#[napi]
pub fn ralph_build_synthesis_prompt(
    extra_guidance: Option<String>,
    seed_goal: Option<String>,
) -> String {
    prompts::build_ralph_synthesis_prompt(extra_guidance.as_deref(), seed_goal.as_deref())
}

/// `RALPH_SYNTHESIS_HINT_MAX_LENGTH`.
#[napi]
pub fn ralph_synthesis_hint_max_length() -> u32 {
    prompts::RALPH_SYNTHESIS_HINT_MAX_LENGTH as u32
}

/// `parseRalphSubmitResult`, as JSON.
#[napi]
pub fn ralph_parse_submit_result(
    response: String,
    json_error: Function<'_, String, String>,
) -> Result<String> {
    with_json_error(json_error, |cb| submit::parse_ralph_submit_result(&response, cb).to_json())
}

/// `decideRalphIterationActions` without `adapterContext`, as JSON.
#[napi]
pub fn ralph_decide_iteration_actions(
    input_json: String,
    json_error: Function<'_, String, String>,
) -> Result<String> {
    let decision_input: iteration::IterationDecisionInput = input(&input_json)?;
    with_json_error(json_error, |cb| {
        iteration::decide_ralph_iteration_actions(&decision_input, cb).to_json()
    })
}

/// `decideRalphFinalCheckActions` without `adapterContext`, as JSON; `nowIso` is required.
#[napi]
pub fn ralph_decide_final_check_actions(
    input_json: String,
    json_error: Function<'_, String, String>,
) -> Result<String> {
    let decision_input: final_check::FinalCheckDecisionInput = input(&input_json)?;
    with_json_error(json_error, |cb| {
        final_check::decide_ralph_final_check_actions(&decision_input, cb).to_json()
    })
}
