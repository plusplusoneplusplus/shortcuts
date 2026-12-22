//! Replays golden.json (recorded from the pre-port TypeScript Ralph logic by
//! fixtures/ralph/generate-golden.cjs) against `core::ralph`.

use std::collections::HashMap;

use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::progress::{
    format_human_answers_block, format_human_input_section, format_progress_section,
    parse_progress_sections, HumanInput, ProgressSection,
};
use coc_native_core::ralph::{
    classifier, final_check, iteration, needs_input, prompts, signal, submit, FromInputJson,
};
use serde_json::Value;

fn golden() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ralph/golden.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("golden.json"))
        .expect("valid golden")
}

fn parse<T: FromInputJson>(value: &Value) -> T {
    T::from_input_json(&value.to_string()).expect("valid case input")
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().expect("string field").to_owned()
}

fn json_string(text: &str) -> String {
    Js::str(text).to_json()
}

fn run(name: &str, input: &Value, json_errors: &HashMap<String, String>) -> String {
    let mut json_error = |raw: &str| {
        json_errors
            .get(raw)
            .cloned()
            .unwrap_or_else(|| panic!("no recorded JSON error for {raw:?}"))
    };
    match name {
        "parseRalphSignal" => {
            let parsed = signal::parse_ralph_signal(&text(input, "text"));
            Js::obj(vec![
                ("signal", Js::str(parsed.signal)),
                ("progress", Js::str(parsed.progress)),
            ])
            .to_json()
        }
        "parseRalphNeedsInput" => {
            needs_input::parse_ralph_needs_input(&text(input, "text"), &mut json_error)
                .to_js()
                .to_json()
        }
        "classifyRalphProgressStagnation" => {
            let sections: Option<Vec<ProgressSection>> = input.get("recentSections").map(parse);
            json_string(classifier::classify_ralph_progress_stagnation(
                &text(input, "progress"),
                sections.as_deref(),
            ))
        }
        "formatProgressSection" => json_string(&format_progress_section(
            input["iteration"].as_f64().expect("iteration"),
            &text(input, "signal"),
            &text(input, "timestamp"),
            input.get("body").and_then(Value::as_str),
        )),
        "parseProgressSections" => Js::Arr(
            parse_progress_sections(&text(input, "md"))
                .iter()
                .map(ProgressSection::to_js)
                .collect(),
        )
        .to_json(),
        "formatHumanAnswersBlock" => {
            json_string(&format_human_answers_block(&parse::<HumanInput>(&input["input"])))
        }
        "formatHumanInputSection" => {
            let context =
                input.get("request").and_then(|r| r.get("context")).and_then(Value::as_str);
            json_string(&format_human_input_section(&parse::<HumanInput>(&input["input"]), context))
        }
        "buildRalphIterationPrompt" => {
            json_string(&prompts::build_ralph_iteration_prompt(&parse(input)))
        }
        "buildFinalCheckPrompt" => json_string(&prompts::build_final_check_prompt(&parse(input))),
        "buildFinalCheckRepairPrompt" => json_string(&prompts::build_final_check_repair_prompt(
            input.get("parseError").and_then(Value::as_str),
        )),
        "parseFinalCheckResult" => {
            final_check::parse_final_check_result(&text(input, "text"), &mut json_error)
                .to_js()
                .to_json()
        }
        "buildRalphSubmitPrompt" => json_string(&prompts::build_ralph_submit_prompt(&parse(input))),
        "parseRalphSubmitResult" => {
            submit::parse_ralph_submit_result(&text(input, "text"), &mut json_error).to_json()
        }
        "decideRalphIterationActions" => {
            iteration::decide_ralph_iteration_actions(&parse(input), &mut json_error).to_json()
        }
        "decideRalphFinalCheckActions" => {
            final_check::decide_ralph_final_check_actions(&parse(input), &mut json_error).to_json()
        }
        "buildRalphSynthesisPrompt" => json_string(&prompts::build_ralph_synthesis_prompt(
            input.get("extraGuidance").and_then(Value::as_str),
            input.get("seedGoal").and_then(Value::as_str),
        )),
        other => panic!("unknown golden function {other}"),
    }
}

/// Removes `\udXXX` escapes of lone surrogates from JSON text.
fn drop_lone_surrogates(json: &str) -> String {
    let value: String = serde_json::from_str::<String>(json).unwrap_or_else(|_| {
        // serde_json rejects lone surrogates; strip the escapes by hand.
        let mut out = json.to_owned();
        for high in 0xD800u32..0xDC00 {
            out = out.replace(&format!("\\u{high:04x}"), "");
        }
        serde_json::from_str(&out).expect("valid JSON string without surrogate halves")
    });
    Js::str(value).to_json()
}

#[test]
fn ralph_matches_the_typescript_golden() {
    let golden = golden();
    let json_errors: HashMap<String, String> =
        serde_json::from_value(golden["jsonErrors"].clone()).expect("jsonErrors map");
    let cases = golden["cases"].as_array().expect("cases");
    assert!(cases.len() > 250, "golden has {} cases", cases.len());
    let mut failures = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let name = case["fn"].as_str().expect("fn");
        let actual = run(name, &case["input"], &json_errors);
        let mut expected = case["output"].as_str().expect("output").to_owned();
        if case.get("divergence").and_then(Value::as_str) == Some("lone-surrogate") {
            expected = drop_lone_surrogates(&expected);
        }
        if actual != expected {
            failures.push(format!(
                "case {index} {name}\n input: {}\n want: {expected}\n  got: {actual}",
                case["input"]
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases differ:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n\n")
    );
}
