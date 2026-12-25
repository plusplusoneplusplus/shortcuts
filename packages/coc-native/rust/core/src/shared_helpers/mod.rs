//! Shared server rules. The browser receives generated contracts and registry data.

pub(crate) mod browser;
pub(crate) mod config;
mod events;
mod provider;
mod repair;
mod schedule;

use serde_json::{json, Value};
use std::cell::RefCell;

thread_local! { static WIRE_KEY: RefCell<String> = RefCell::new("\0coc-wire".into()); }

struct WireScope(String);
impl Drop for WireScope {
    fn drop(&mut self) {
        WIRE_KEY.with(|key| *key.borrow_mut() = std::mem::take(&mut self.0));
    }
}

pub fn data() -> Value {
    let mut data: Value = serde_json::from_str(include_str!("config-registry.json"))
        .expect("Config registry is valid JSON");
    data["constants"] = json!({
        "BROWSER_ACTIONS": browser::ACTIONS,
        "BROWSER_TOOL_DESCRIPTION": browser::DESCRIPTION,
        "BROWSER_SCHEMA_CHAR_BUDGET": 1800,
        "USAGE_LIMIT_RETRY_WAKEUP_PREFIX": "usage-retry_",
        "USAGE_LIMIT_RETRY_METADATA_KEY": "usageLimitRetry",
        "SCRUB_MIN_INTERVAL_MS": 3600000,
        "SCRUB_DEFAULT_CRON": "0 9 * * *",
        "WORKSPACE_PREVIEW_BINARY_EXTENSIONS": browser::BINARY_EXTENSIONS,
        "SCRUB_CRON_PRESETS": [
            {"label":"Every 6h","cron":"0 */6 * * *"},
            {"label":"Every 12h","cron":"0 */12 * * *"},
            {"label":"Every 24h","cron":"0 9 * * *"}
        ]
    });
    data["constants"].as_object_mut().unwrap().extend(events::data().as_object().unwrap().clone());
    data["constants"]["BROWSER_TOOL_PARAMETERS"] = browser::parameters();
    data["constants"]["FEATURE_CARD_GROUPS"] = data["groups"].clone();
    data["constants"]["FEATURE_SETTING_TABS"] = data["tabs"].clone();
    data
}

/// The dashboard's feature flags for a config, by name.
pub fn runtime_flags(config: &Value) -> Value {
    let mut flags = config::call("runtimeFlags", &json!([config])).unwrap_or_default();
    if let Some(flags) = flags.as_object_mut() {
        flags.retain(|_, value| !undefined(value));
    }
    flags
}

/// The provider that the rules of Auto routing pick (coc's
/// `resolveAutoAgentProvider`), with why, or the `error` that there is none.
pub fn pick_provider(rules: &Value, known: &Value) -> Value {
    fn told(value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(told),
            Value::Object(entries) => {
                entries.retain(|_, value| !undefined(value));
                entries.values_mut().for_each(told);
            }
            _ => {}
        }
    }
    let mut picked = provider::resolve(rules, known);
    told(&mut picked);
    picked
}

pub fn call(operation: &str, args: &Value) -> Result<Value, String> {
    let marker = args["marker"].as_str().unwrap_or("\0coc-wire");
    let _scope = WireScope(WIRE_KEY.with(|key| key.replace(marker.into())));
    let args = args.get("args").unwrap_or(args);
    match operation {
        "configDefaults"
        | "flattenConfig"
        | "validateSetting"
        | "settingRead"
        | "settingApply"
        | "configPath"
        | "runtimeFlags"
        | "setPathPlan"
        | "deletePathPlan"
        | "normalizeCustomSetting"
        | "adminKeys"
        | "adminDefinitionIndex"
        | "featureSettings"
        | "featureTab" => config::call(operation, args),
        "browserValidate"
        | "browserApprovalSite"
        | "validateBrowserApprovalUrl"
        | "serializeBrowserAnnotations"
        | "isImageDataUrl"
        | "isDisplayImageDataUrl"
        | "isUnsupportedWorkspacePreviewFile" => browser::call(operation, args),
        "resolveAutoAgentProvider"
        | "resolveDefaultAgentProvider"
        | "isConcreteAgentProvider"
        | "quotaPercent"
        | "quotaUsedPercent"
        | "quotaIndexes"
        | "tightestQuotaIndex"
        | "mostConstrainedQuota"
        | "isUsageLimitError"
        | "usageResetAt"
        | "exhaustedQuotaResetAt"
        | "usageRetryValid"
        | "usageWaitValid" => provider::call(operation, args),
        "validateScrubCron" | "slugifyName" => schedule::call(operation, args),
        "parseRepoEventTriggers"
        | "matchesRepoEventFilter"
        | "matchesRepoEventTrigger"
        | "describeRepoEventTrigger"
        | "repoEventItemKey"
        | "summarizeRepoEvent" => events::call(operation, args),
        "buildPushThenStopRules"
        | "buildBranchDeliveryContract"
        | "buildFailureScopeRules"
        | "buildLogExcerptBlock"
        | "buildCiFixPrompt"
        | "buildConflictRepairPrompt" => repair::call(operation, args),
        _ => Err(format!("Unknown shared helper operation: {operation}")),
    }
}

pub(super) fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or_else(|| match tag(value, "number").and_then(Value::as_str) {
        Some("NaN") => f64::NAN,
        Some("Infinity") => f64::INFINITY,
        Some("-Infinity") => f64::NEG_INFINITY,
        _ => f64::NAN,
    })
}

pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(_) => number(value) != 0.0 && !number(value).is_nan(),
        _ if undefined(value) => false,
        _ if tag(value, "number").is_some() => number(value) != 0.0 && !number(value).is_nan(),
        _ => true,
    }
}

pub(super) fn units(value: &Value) -> Vec<u16> {
    if let Some(text) = value.as_str() {
        text.encode_utf16().collect()
    } else {
        tag(value, "utf16")
            .and_then(Value::as_array)
            .map(|units| {
                units.iter().filter_map(|unit| unit.as_u64().map(|unit| unit as u16)).collect()
            })
            .unwrap_or_default()
    }
}

pub(super) fn text(value: &Value) -> String {
    String::from_utf16_lossy(&units(value))
}

pub(super) fn string(value: &Value) -> bool {
    value.is_string() || tag(value, "utf16").is_some()
}

pub(super) fn object(value: &Value) -> bool {
    value.is_object()
        && !["undefined", "number", "utf16", "unsupported"]
            .iter()
            .any(|kind| tag(value, kind).is_some())
}

pub(super) fn undefined(value: &Value) -> bool {
    tag(value, "undefined").is_some()
}

pub(super) fn tag<'a>(value: &'a Value, kind: &str) -> Option<&'a Value> {
    WIRE_KEY.with(|key| {
        let encoded = value.get(key.borrow().as_str())?;
        (encoded["kind"] == kind).then(|| &encoded["value"])
    })
}

pub(super) fn wire(kind: &str, value: Value) -> Value {
    WIRE_KEY.with(|key| {
        Value::Object(
            [(key.borrow().clone(), json!({"kind":kind,"value":value}))].into_iter().collect(),
        )
    })
}

pub(super) fn absent() -> Value {
    wire("undefined", Value::Null)
}

pub(super) fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}
