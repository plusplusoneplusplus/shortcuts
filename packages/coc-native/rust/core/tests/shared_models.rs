use coc_native_core::shared_models::{
    get_supported_reasoning_efforts, resolve_reasoning_effort, resolve_reasoning_selection,
    ModelInfo,
    ReasoningEffort::{High, Medium, Xhigh},
    ReasoningModelMetadata, ResolveReasoningEffortOptions,
};
use serde_json::json;

fn options(value: serde_json::Value) -> ResolveReasoningEffortOptions {
    serde_json::from_value(value).unwrap()
}

fn model(raw: serde_json::Value) -> serde_json::Value {
    json!({
        "id": "variant-xhigh", "name": "Variant",
        "capabilities": {
            "supports": {"vision": false, "reasoningEffort": true, "reasoning_effort": raw},
            "limits": {"max_context_window_tokens": 200000}
        },
        "supportedReasoningEfforts": ["medium"],
        "defaultReasoningEffort": "medium",
        "billing": {"multiplier": 2, "tokenPrices": {"longContext": {"contextMax": 400000}}}
    })
}

#[test]
fn capability_precedence_preserves_unknown_empty_and_opt_out() {
    assert_eq!(get_supported_reasoning_efforts(None), None);
    for (raw, expected) in [
        (json!(null), vec![Medium]),
        (json!("high"), vec![Medium]),
        (json!([]), vec![]),
        (json!(["max", null, 1, "high", "high", "xhigh"]), vec![High, Xhigh]),
    ] {
        let metadata: ReasoningModelMetadata = serde_json::from_value(json!({
            "capabilities": {"supports": {"reasoning_effort": raw}},
            "supportedReasoningEfforts": ["medium"]
        }))
        .unwrap();
        assert_eq!(get_supported_reasoning_efforts(Some(&metadata)), Some(expected));
    }
    let disabled: ReasoningModelMetadata = serde_json::from_value(json!({
        "capabilities": {"supports": {"reasoningEffort": false, "reasoning_effort": ["high"]}}
    }))
    .unwrap();
    assert_eq!(get_supported_reasoning_efforts(Some(&disabled)), Some(vec![]));
}

#[test]
fn selection_uses_raw_metadata_and_preserves_model_contract() {
    let input = options(json!({"modelId": "variant-xhigh", "model": model(json!(["xhigh"]))}));
    let selected = resolve_reasoning_selection(&input).unwrap();
    assert_eq!(selected.model_id.as_deref(), Some("variant"));
    assert_eq!(selected.reasoning_effort, Some(Xhigh));
    let catalog: ModelInfo = serde_json::from_value(model(json!(["xhigh"]))).unwrap();
    let serialized = serde_json::to_value(catalog).unwrap();
    assert_eq!(serialized["capabilities"]["supports"]["reasoning_effort"], json!(["xhigh"]));
    assert_eq!(serialized["capabilities"]["limits"]["max_context_window_tokens"], 200000.0);
    assert_eq!(serialized["billing"]["tokenPrices"]["longContext"]["contextMax"], 400000.0);
}

#[test]
fn defaults_fallbacks_and_override_errors_match_the_sdk_contract() {
    let mut input = options(json!({"model": model(json!(["low", "high", "xhigh"]))}));
    assert_eq!(resolve_reasoning_effort(&input).unwrap(), Some(High));
    input.model.as_mut().unwrap().default_reasoning_effort = Some("xhigh".into());
    assert_eq!(resolve_reasoning_effort(&input).unwrap(), Some(Xhigh));
    input.requested_effort = Some("medium".into());
    assert_eq!(resolve_reasoning_effort(&input).unwrap_err(),
        "Unsupported reasoning effort \"medium\" requested for model \"variant-xhigh\". Supported efforts: low, high, xhigh");
    input.requested_effort = Some("max".into());
    assert_eq!(resolve_reasoning_effort(&input).unwrap_err(),
        "Unsupported reasoning effort \"max\" requested for model \"unknown\". Known efforts: low, medium, high, xhigh");
}

#[test]
fn missing_metadata_suffix_fallback_never_overrides_an_sdk_opt_out() {
    let input = options(json!({"modelId": "variant-xhigh"}));
    assert_eq!(resolve_reasoning_selection(&input).unwrap().reasoning_effort, Some(Xhigh));
    let mut catalog = model(json!(null));
    catalog["capabilities"]["supports"]["reasoningEffort"] = json!(false);
    let input = options(json!({"modelId": "variant-xhigh", "model": catalog}));
    let selected = resolve_reasoning_selection(&input).unwrap();
    assert_eq!(selected.reasoning_effort, None);
    assert_eq!(selected.model_id.as_deref(), Some("variant-xhigh"));
    assert_eq!(
        resolve_reasoning_selection(&options(json!({"modelId": "-high"})))
            .unwrap()
            .model_id
            .as_deref(),
        Some("-high")
    );
}
