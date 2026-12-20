//! Bodies and parsing, ported from `coc-agent-sdk/test/copilot-http/client.test.ts`
//! plus every error branch.

use serde_json::{json, Value};

use super::*;
use crate::copilot_http::binding::{binding_for, default_bindings};

fn binding(model: &str) -> Binding {
    binding_for(Some(&json!(model)), &default_bindings()).unwrap()
}

fn chat_binding() -> Binding {
    Binding {
        api: Api::ChatCompletions,
        reported_models: vec!["gpt-4.1".into()],
        output_limit_field: "max_completion_tokens".into(),
        json_schema: true,
        reasoning_efforts: Some(vec!["low".into()]),
    }
}

fn keys(input: &Value) -> Vec<String> {
    input.as_object().unwrap().keys().cloned().collect()
}

fn body(input: Value, b: &Binding) -> Result<Value, DirectError> {
    let model = input["model"].as_str().unwrap_or("m").to_string();
    serialize_completion(&input.to_string(), &keys(&input), &model, b)
        .map(|(body, _)| serde_json::from_str(&body).unwrap())
}

fn err(input: Value, b: &Binding) -> (Code, String) {
    let e = body(input, b).unwrap_err();
    (e.code, e.message)
}

const MESSAGES: &str = "Direct completion requires ordered text messages.";
const OPTIONS: &str = "Selected model binding does not support these completion options.";

#[test]
fn responses_body_moves_leading_system_messages_to_instructions() {
    let b = binding("gpt-5.4-mini");
    let input = json!({ "model": "gpt-5.4-mini", "api": "responses", "maxOutputTokens": 50, "messages": [
        { "role": "system", "content": "be brief" }, { "role": "system", "content": "line\nbreak" },
        { "role": "user", "content": "hi" }, { "role": "assistant", "content": "yo" }, { "role": "user", "content": "again" } ] });
    assert_eq!(
        body(input, &b).unwrap(),
        json!({ "model": "gpt-5.4-mini", "stream": false, "max_output_tokens": 50,
        "store": false, "instructions": "be brief\n\nline\nbreak",
        "input": [{ "role": "user", "content": "hi" }, { "role": "assistant", "content": "yo" }, { "role": "user", "content": "again" }] })
    );
}

#[test]
fn bodies_keep_the_callers_key_order_and_escapes() {
    let b = binding("gpt-5.4-mini");
    // Exactly what `JSON.stringify` sends, lone surrogate escape included.
    let input = r#"{"model":"gpt-5.4-mini","api":"responses","messages":[{"role":"system","content":"s\ud800"},{"content":"u\u0001","role":"user"}],"jsonSchema":{"strict":true,"name":"t","schema":{"type":"object","properties":{"z":{"type":"string"},"a":{"type":"string"}},"required":["z","a"],"additionalProperties":false}}}"#;
    let keys: Vec<String> = ["model", "api", "messages", "jsonSchema"].map(String::from).to_vec();
    let (text, options) = serialize_completion(input, &keys, "gpt-5.4-mini", &b).unwrap();
    assert_eq!(
        text,
        r#"{"model":"gpt-5.4-mini","stream":false,"store":false,"instructions":"s\ud800","input":[{"content":"u\u0001","role":"user"}],"text":{"format":{"type":"json_schema","strict":true,"name":"t","schema":{"type":"object","properties":{"z":{"type":"string"},"a":{"type":"string"}},"required":["z","a"],"additionalProperties":false}}}}"#
    );
    assert_eq!(options, Options { json_schema: true, reasoning_effort: false });
}

#[test]
fn chat_body_maps_schema_reasoning_and_limit() {
    let input = json!({ "model": "gpt-4.1", "api": "chat-completions", "maxOutputTokens": 9, "reasoningEffort": "low",
        "jsonSchema": { "name": "n", "schema": { "type": "string" }, "strict": false },
        "messages": [{ "role": "system", "content": "s" }, { "role": "user", "content": "u" }] });
    assert_eq!(
        body(input, &chat_binding()).unwrap(),
        json!({ "model": "gpt-4.1", "stream": false, "max_completion_tokens": 9,
        "messages": [{ "role": "system", "content": "s" }, { "role": "user", "content": "u" }],
        "response_format": { "type": "json_schema", "json_schema": { "name": "n", "schema": { "type": "string" }, "strict": false } },
        "reasoning_effort": "low" })
    );
    // Responses reasoning goes under `reasoning.effort`.
    let mut b = binding("gpt-5.4-mini");
    b.reasoning_efforts = Some(vec!["high".into()]);
    let out = body(
        json!({ "model": "gpt-5.4-mini", "api": "responses", "reasoningEffort": "high",
        "messages": [{ "role": "user", "content": "u" }] }),
        &b,
    )
    .unwrap();
    assert_eq!(out["reasoning"], json!({ "effort": "high" }));
}

#[test]
fn ineligible_inputs() {
    let b = binding("gpt-5.4-mini");
    let user = json!([{ "role": "user", "content": "u" }]);
    let with = |extra: Value| {
        let mut input = json!({ "model": "gpt-5.4-mini", "api": "responses", "messages": user });
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        input
    };
    assert_eq!(
        err(with(json!({ "tools": [] })), &b),
        (Code::NotEligible, "Direct completion accepts only stateless text options.".into())
    );
    // `timeoutMs` and `signal` are the caller's, not body fields.
    assert!(body(with(json!({ "timeoutMs": 5, "signal": {} })), &b).is_ok());
    for messages in [
        json!([]),
        json!("hi"),
        json!(null),
        json!([{ "role": "system", "content": "s" }]),
        json!([null]),
        json!([{ "role": "tool", "content": "x" }]),
        json!([{ "role": "user", "content": 5 }]),
        json!([{ "role": "user", "content": "x", "name": "n" }]),
        json!([{ "role": "user" }]),
        json!([{ "content": "x" }]),
        json!([["user", "x"]]),
    ] {
        assert_eq!(
            err(with(json!({ "messages": messages })), &b),
            (Code::NotEligible, MESSAGES.into()),
            "{messages}"
        );
    }
    let mut no_messages = with(json!({}));
    no_messages.as_object_mut().unwrap().remove("messages");
    assert_eq!(err(no_messages, &b).1, MESSAGES);
    let huge = "x".repeat(MAX_DIRECT_REQUEST_BYTES);
    assert_eq!(
        err(with(json!({ "messages": [{ "role": "user", "content": huge }] })), &b),
        (Code::NotEligible, "Copilot completion request exceeds the text limit.".into())
    );
}

#[test]
fn unsupported_options() {
    let b = binding("gpt-5.4-mini");
    let base = |extra: Value| {
        let mut input = json!({ "model": "gpt-5.4-mini", "api": "responses", "messages": [{ "role": "user", "content": "u" }] });
        for (k, v) in extra.as_object().unwrap() {
            input[k] = v.clone();
        }
        input
    };
    let schema = |s: Value| json!({ "jsonSchema": { "name": "n", "strict": true, "schema": s } });
    let cases = [
        json!({ "maxOutputTokens": 0 }),
        json!({ "maxOutputTokens": -1 }),
        json!({ "maxOutputTokens": 1.5 }),
        json!({ "maxOutputTokens": null }),
        json!({ "maxOutputTokens": "5" }),
        json!({ "maxOutputTokens": 9_007_199_254_740_992u64 }),
        json!({ "reasoningEffort": "low" }),
        json!({ "reasoningEffort": null }),
        json!({ "jsonSchema": null }),
        json!({ "jsonSchema": "x" }),
        json!({ "jsonSchema": [] }),
        json!({ "jsonSchema": { "name": "n", "strict": true, "schema": {}, "extra": 1 } }),
        json!({ "jsonSchema": { "name": "bad name", "strict": true, "schema": {} } }),
        json!({ "jsonSchema": { "name": "n".repeat(65), "strict": true, "schema": {} } }),
        json!({ "jsonSchema": { "name": "n", "strict": "yes", "schema": {} } }),
        json!({ "jsonSchema": { "name": "n", "strict": true } }),
        schema(json!({ "format": "date" })),
        schema(json!({ "type": "date" })),
        schema(json!({ "type": ["string", ["null"]] })),
        schema(json!({ "type": null })),
        schema(json!({ "properties": [] })),
        schema(json!({ "properties": { "a": 5 } })),
        schema(json!({ "properties": { "a": {} }, "required": ["b"] })),
        schema(json!({ "required": "a" })),
        schema(json!({ "required": ["a"] })),
        schema(json!({ "additionalProperties": true })),
        schema(json!({ "additionalProperties": {} })),
        schema(json!({ "items": null })),
        schema(json!({ "anyOf": [] })),
        schema(json!({ "anyOf": [{ "type": "x" }] })),
        schema(json!({ "enum": [] })),
        schema(json!({ "enum": [{}] })),
        schema(json!({ "enum": "a" })),
        schema(json!({ "description": 5 })),
        schema(json!(null)),
        schema(json!([])),
        json!({ "messages": [{ "role": "user", "content": "u" }, { "role": "system", "content": "late" }] }),
    ];
    for case in cases {
        assert_eq!(err(base(case.clone()), &b), (Code::UnsupportedModel, OPTIONS.into()), "{case}");
    }
    // Deeper than 32 levels.
    let mut deep = json!({ "type": "string" });
    for _ in 0..33 {
        deep = json!({ "type": "array", "items": deep });
    }
    assert_eq!(err(base(schema(deep)), &b).0, Code::UnsupportedModel);
    // A binding without schema support refuses any schema.
    assert_eq!(err(json!({ "model": "gpt-4.1", "api": "chat-completions", "messages": [{ "role": "user", "content": "u" }],
        "jsonSchema": { "name": "n", "strict": true, "schema": {} } }), &binding("gpt-4.1")).1, OPTIONS);
    // The accepted subset.
    let ok = schema(json!({ "type": ["object", "null"], "description": "d", "properties": {
        "a": { "type": "string", "enum": ["x", 1, true, null] }, "b": { "type": "array", "items": { "anyOf": [{ "type": "integer" }, { "type": "number" }] } } },
        "required": ["a"], "additionalProperties": false }));
    assert!(body(base(ok), &b).is_ok());
    assert!(body(base(schema(json!({ "type": [] }))), &b).is_ok());
}

fn answer(text: &str) -> Value {
    json!({ "model": "gpt-5.4-mini-2026-03-17", "status": "completed", "output": [
        { "type": "reasoning", "encrypted_content": "private" },
        { "type": "message", "role": "assistant", "status": "completed", "content": [{ "type": "output_text", "text": text }] }],
        "usage": { "input_tokens": 10, "output_tokens": 5, "total_tokens": 15, "input_tokens_details": { "cached_tokens": 2, "cache_write_tokens": 0 } },
        "copilot_usage": { "total_nano_aiu": 123 } })
}

fn chat(message: Value, finish: &str) -> Value {
    json!({ "model": "gpt-4.1-2025-04-14", "choices": [{ "finish_reason": finish, "message": message }, { "finish_reason": "stop", "message": { "role": "assistant", "content": "second" } }] })
}

#[test]
fn parses_responses_text_usage_and_billing_units() {
    let parsed =
        parse_completion(&answer("hello"), Api::Responses, &binding("gpt-5.4-mini")).unwrap();
    assert_eq!(parsed.text, "hello");
    assert_eq!(parsed.reported_model, "gpt-5.4-mini-2026-03-17");
    assert_eq!(parsed.total_nano_aiu, Some(123));
    assert_eq!(
        parsed.usage.token_usage,
        Some(json!({ "inputTokens": 10, "outputTokens": 5, "totalTokens": 15,
        "cacheReadTokens": 2, "cacheWriteTokens": 0, "turnCount": 1 }))
    );
    let mut two = answer("a");
    two["output"][1]["content"] =
        json!([{ "type": "output_text", "text": "a" }, { "type": "output_text", "text": "b" }]);
    assert_eq!(
        parse_completion(&two, Api::Responses, &binding("gpt-5.4-mini")).unwrap().text,
        "ab"
    );
}

#[test]
fn parses_only_the_first_completed_chat_choice() {
    let ok = chat(json!({ "role": "assistant", "content": "first", "tool_calls": [] }), "stop");
    assert_eq!(
        parse_completion(&ok, Api::ChatCompletions, &binding("gpt-4.1")).unwrap().text,
        "first"
    );
    let keyed = json!({ "model": "gpt-4.1", "choices": { "0": { "finish_reason": "stop", "message": { "role": "assistant", "content": "k" } } } });
    assert_eq!(
        parse_completion(&keyed, Api::ChatCompletions, &binding("gpt-4.1")).unwrap().text,
        "k"
    );
}

#[test]
fn rejects_every_invalid_completion() {
    let b = binding("gpt-5.4-mini");
    let invalid = "Copilot returned an invalid completion response.";
    let check = |data: Value, api: Api, b: &Binding, code: Code, message: &str| {
        let e = parse_completion(&data, api, b).unwrap_err();
        assert_eq!((e.code, e.message.as_str()), (code, message), "{data}");
    };
    check(json!([]), Api::Responses, &b, Code::InvalidResponse, invalid);
    check(json!(null), Api::Responses, &b, Code::InvalidResponse, invalid);
    for model in [json!("gpt-4o"), json!(null), json!(5)] {
        let mut data = answer("x");
        data["model"] = model;
        check(
            data,
            Api::Responses,
            &b,
            Code::ModelMismatch,
            "Copilot did not report an explicitly accepted model identity.",
        );
    }
    let mutate = |f: &dyn Fn(&mut Value)| {
        let mut data = answer("x");
        f(&mut data);
        data
    };
    for data in [
        mutate(&|d| d["status"] = json!("incomplete")),
        mutate(&|d| d["error"] = json!({ "code": "x" })),
        mutate(&|d| d["incomplete_details"] = json!({ "reason": "max_output_tokens" })),
        mutate(&|d| d["output"] = json!({})),
        mutate(&|d| d["output"][1]["type"] = json!("function_call")),
        mutate(&|d| d["output"][1]["role"] = json!("user")),
        mutate(&|d| d["output"][1]["status"] = json!("in_progress")),
        mutate(&|d| d["output"][1]["content"] = json!("x")),
        mutate(&|d| d["output"][1]["content"][0]["type"] = json!("refusal")),
        mutate(&|d| d["output"][1]["content"][0]["text"] = json!(5)),
    ] {
        check(data, Api::Responses, &b, Code::InvalidResponse, invalid);
    }
    // `null` items threw a TypeError in the TypeScript: a generic failure.
    check(
        mutate(&|d| d["output"][1] = json!(null)),
        Api::Responses,
        &b,
        Code::UpstreamFailed,
        "Copilot HTTP request failed.",
    );
    check(
        mutate(&|d| d["output"][1]["content"][0] = json!(null)),
        Api::Responses,
        &b,
        Code::UpstreamFailed,
        "Copilot HTTP request failed.",
    );
    for text in ["", "  \n\t\u{feff}\u{3000}"] {
        check(
            answer(text),
            Api::Responses,
            &b,
            Code::InvalidResponse,
            "Copilot returned empty completion text.",
        );
    }
    // NEL is not JavaScript whitespace.
    assert!(parse_completion(&answer("\u{85}"), Api::Responses, &b).is_ok());
    check(
        mutate(&|d| d["copilot_usage"]["total_nano_aiu"] = json!(-1)),
        Api::Responses,
        &b,
        Code::InvalidResponse,
        "Copilot returned invalid token usage.",
    );

    let c = binding("gpt-4.1");
    let assistant = |extra: Value| {
        let mut m = json!({ "role": "assistant", "content": "x" });
        for (k, v) in extra.as_object().unwrap() {
            m[k] = v.clone();
        }
        m
    };
    for data in [
        chat(assistant(json!({})), "length"),
        chat(assistant(json!({ "role": "user" })), "stop"),
        chat(assistant(json!({ "refusal": "no" })), "stop"),
        chat(assistant(json!({ "tool_calls": [{}] })), "stop"),
        chat(assistant(json!({ "tool_calls": null })), "stop"),
        chat(assistant(json!({ "function_call": { "name": "f" } })), "stop"),
        chat(assistant(json!({ "content": null })), "stop"),
        chat(json!(null), "stop"),
        json!({ "model": "gpt-4.1", "choices": [] }),
        json!({ "model": "gpt-4.1", "choices": [null] }),
        json!({ "model": "gpt-4.1" }),
    ] {
        check(data, Api::ChatCompletions, &c, Code::InvalidResponse, invalid);
    }
    assert!(parse_completion(
        &chat(assistant(json!({ "refusal": "" })), "stop"),
        Api::ChatCompletions,
        &c
    )
    .is_ok());
}

#[test]
fn usage_is_never_synthesized() {
    let b = binding("gpt-5.4-mini");
    let with_usage = |usage: Value| {
        let mut data = answer("x");
        data["usage"] = usage;
        parse_completion(&data, Api::Responses, &b)
    };
    let mut data = answer("x");
    data.as_object_mut().unwrap().remove("usage");
    assert_eq!(
        parse_completion(&data, Api::Responses, &b).unwrap().usage.unavailable_reason,
        Some("Upstream omitted token usage.")
    );
    assert_eq!(
        with_usage(json!(null)).unwrap().usage.unavailable_reason,
        Some("Upstream omitted token usage.")
    );
    assert_eq!(
        with_usage(json!({ "input_tokens": 1 })).unwrap().usage,
        Usage {
            unavailable_reason: Some("Upstream omitted required token counts."),
            ..Default::default()
        }
    );
    assert_eq!(with_usage(json!({ "input_tokens": 3, "output_tokens": 2, "total_tokens": 5, "input_tokens_details": { "cached_tokens": 1 } })).unwrap().usage,
        Usage { unavailable_reason: Some("Upstream omitted cache counts required by shared TokenUsage."),
            token_counts: Some(json!({ "inputTokens": 3, "outputTokens": 2, "totalTokens": 5, "turnCount": 1, "cacheReadTokens": 1 })), token_usage: None });
    let invalid = |usage: Value, message: &str| {
        let e = with_usage(usage.clone()).unwrap_err();
        assert_eq!((e.code, e.message.as_str()), (Code::InvalidResponse, message), "{usage}");
    };
    invalid(json!([]), "Copilot returned invalid token usage.");
    invalid(json!("x"), "Copilot returned invalid token usage.");
    invalid(json!({ "input_tokens": -1 }), "Copilot returned invalid token usage.");
    invalid(json!({ "input_tokens": 1.5 }), "Copilot returned invalid token usage.");
    invalid(json!({ "input_tokens": null }), "Copilot returned invalid token usage.");
    invalid(json!({ "input_tokens_details": null }), "Copilot returned invalid cache usage.");
    invalid(json!({ "input_tokens_details": [] }), "Copilot returned invalid cache usage.");
    invalid(
        json!({ "input_tokens": 1, "output_tokens": 1, "total_tokens": 3 }),
        "Copilot returned contradictory token totals.",
    );
    invalid(
        json!({ "input_tokens": 1, "input_tokens_details": { "cached_tokens": 1, "cache_write_tokens": 1 } }),
        "Copilot returned contradictory cache usage.",
    );
    invalid(
        json!({ "output_tokens": 1, "output_tokens_details": { "reasoning_tokens": 2 } }),
        "Copilot returned contradictory reasoning usage.",
    );
    // Chat Completions field names.
    let mut chat_data = chat(json!({ "role": "assistant", "content": "x" }), "stop");
    chat_data["usage"] = json!({ "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15, "prompt_tokens_details": { "cached_tokens": 2, "cache_write_tokens": 0 } });
    assert_eq!(
        parse_completion(&chat_data, Api::ChatCompletions, &binding("gpt-4.1"))
            .unwrap()
            .usage
            .token_usage
            .unwrap()["cacheReadTokens"],
        2
    );
}
