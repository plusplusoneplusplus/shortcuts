//! Explicit model to wire-protocol bindings. A model is used directly only
//! when a binding names its protocol, output-limit field and the model ids the
//! service may report back.

use serde_json::{json, Map, Value};

use super::error::{Code, DirectError};
use super::truthy;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Api {
    Responses,
    ChatCompletions,
}

impl Api {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "responses" => Some(Api::Responses),
            "chat-completions" => Some(Api::ChatCompletions),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Api::Responses => "responses",
            Api::ChatCompletions => "chat-completions",
        }
    }

    /// The path under the endpoint, and the catalog's `supported_endpoints` entry.
    pub fn path(self) -> &'static str {
        match self {
            Api::Responses => "/responses",
            Api::ChatCompletions => "/chat/completions",
        }
    }
}

/// A validated binding.
#[derive(Clone, Debug, PartialEq)]
pub struct Binding {
    pub api: Api,
    pub reported_models: Vec<String>,
    pub output_limit_field: String,
    pub json_schema: bool,
    pub reasoning_efforts: Option<Vec<String>>,
}

impl Binding {
    pub fn to_json(&self) -> Value {
        let mut out = json!({
            "api": self.api.as_str(),
            "reportedModels": self.reported_models,
            "outputLimitField": self.output_limit_field,
            "jsonSchema": self.json_schema,
        });
        if let Some(efforts) = &self.reasoning_efforts {
            out["reasoningEfforts"] = json!(efforts);
        }
        out
    }
}

/// The built-in bindings (`COPILOT_HTTP_BINDINGS`).
pub fn default_bindings() -> Map<String, Value> {
    let value = json!({
        "gpt-6-luna": { "api": "responses", "outputLimitField": "max_output_tokens", "jsonSchema": true,
            "reportedModels": ["gpt-6-luna"] },
        "gpt-5.4-mini": { "api": "responses", "outputLimitField": "max_output_tokens", "jsonSchema": true,
            "reportedModels": ["gpt-5.4-mini", "gpt-5.4-mini-2026-03-17"] },
        "gpt-4.1": { "api": "chat-completions", "outputLimitField": "max_tokens", "jsonSchema": false,
            "reportedModels": ["gpt-4.1", "gpt-4.1-2025-04-14"] },
    });
    match value {
        Value::Object(map) => map,
        _ => unreachable!(),
    }
}

/// `^[a-zA-Z0-9._-]{1,128}$`
pub fn model_id_valid(model: &str) -> bool {
    (1..=128).contains(&model.len())
        && model.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn unsupported_binding() -> DirectError {
    DirectError::new(
        Code::UnsupportedModel,
        "Select an explicit supported Copilot model/protocol binding.",
    )
}

/// Look up and validate the binding for `model` among `bindings` (the
/// caller's configured map, or the defaults).
pub fn binding_for(
    model: Option<&Value>,
    bindings: &Map<String, Value>,
) -> Result<Binding, DirectError> {
    let model = match model.and_then(Value::as_str) {
        Some(m) if model_id_valid(m) => m,
        _ => {
            return Err(DirectError::new(
                Code::UnsupportedModel,
                "Select an explicit supported Copilot model.",
            ))
        }
    };
    let raw = bindings.get(model).ok_or_else(unsupported_binding)?;
    parse_binding(raw).ok_or_else(unsupported_binding)
}

fn parse_binding(raw: &Value) -> Option<Binding> {
    let api = Api::parse(raw.get("api")?.as_str()?)?;
    let reported: Vec<String> = match raw.get("reportedModels") {
        Some(Value::Array(ids)) => ids
            .iter()
            .map(|id| id.as_str().filter(|s| !s.is_empty()).map(str::to_string))
            .collect::<Option<_>>()?,
        _ => return None,
    };
    if reported.is_empty() {
        return None;
    }
    let field = raw.get("outputLimitField").and_then(Value::as_str)?;
    let field_ok = match api {
        Api::Responses => field == "max_output_tokens",
        Api::ChatCompletions => field == "max_tokens" || field == "max_completion_tokens",
    };
    if !field_ok {
        return None;
    }
    let reasoning_efforts = match raw.get("reasoningEfforts") {
        Some(Value::Array(items)) => {
            Some(items.iter().filter_map(Value::as_str).map(str::to_string).collect())
        }
        _ => None,
    };
    Some(Binding {
        api,
        reported_models: reported,
        output_limit_field: field.to_string(),
        json_schema: raw.get("jsonSchema").is_some_and(truthy),
        reasoning_efforts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        let defaults = default_bindings();
        for model in ["gpt-6-luna", "gpt-5.4-mini", "gpt-4.1"] {
            binding_for(Some(&json!(model)), &defaults).unwrap();
        }
        assert_eq!(
            binding_for(Some(&json!("gpt-4.1")), &defaults).unwrap().api,
            Api::ChatCompletions
        );
    }

    #[test]
    fn rejects_unknown_malformed_and_contradictory_bindings() {
        let defaults = default_bindings();
        let code =
            |model: Value, map: &Map<String, Value>| binding_for(Some(&model), map).unwrap_err();
        assert_eq!(code(json!("gpt-9"), &defaults).message, unsupported_binding().message);
        assert_eq!(
            code(json!("bad model"), &defaults).message,
            "Select an explicit supported Copilot model."
        );
        assert_eq!(code(json!(5), &defaults).code, Code::UnsupportedModel);
        assert_eq!(
            code(json!("x".repeat(129)), &defaults).message,
            "Select an explicit supported Copilot model."
        );
        assert!(binding_for(None, &defaults).is_err());
        let map = |b: Value| match json!({ "m": b }) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };
        for bad in [
            json!({ "api": "responses", "outputLimitField": "max_tokens", "reportedModels": ["m"] }),
            json!({ "api": "chat-completions", "outputLimitField": "max_output_tokens", "reportedModels": ["m"] }),
            json!({ "api": "responses", "outputLimitField": "max_output_tokens", "reportedModels": [] }),
            json!({ "api": "responses", "outputLimitField": "max_output_tokens", "reportedModels": [""] }),
            json!({ "api": "responses", "outputLimitField": "max_output_tokens", "reportedModels": [1] }),
            json!({ "api": "agent", "outputLimitField": "max_output_tokens", "reportedModels": ["m"] }),
            json!(null),
        ] {
            assert_eq!(code(json!("m"), &map(bad)).message, unsupported_binding().message);
        }
        // Inherited names are not bindings.
        assert!(binding_for(Some(&json!("constructor")), &defaults).is_err());
    }
}
