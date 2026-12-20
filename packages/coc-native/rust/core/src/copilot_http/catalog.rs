//! `validateCatalog`: the `/models` entry for a model must exist, be enabled,
//! and agree with the explicit binding and the requested options.

use serde_json::Value;

use super::binding::Binding;
use super::error::{Code, DirectError};
use super::wire::Options;
use super::{field, truthy};

pub fn validate_catalog(
    data: &Value,
    model: &str,
    binding: &Binding,
    options: Option<&Options>,
) -> Result<(), DirectError> {
    let invalid = || DirectError::invalid("Copilot returned an invalid model catalog.");
    let list = data.get("data").and_then(Value::as_array).ok_or_else(invalid)?;
    if list.iter().any(|m| !truthy(m) || !m.get("id").is_some_and(Value::is_string)) {
        return Err(invalid());
    }
    let entry = list
        .iter()
        .find(|m| m.get("id").and_then(Value::as_str) == Some(model))
        .ok_or_else(|| {
            DirectError::new(
                Code::UnsupportedModel,
                "Selected model is absent from the Copilot catalog.",
            )
        })?;
    if let Some(state) = field(entry.get("policy"), "state") {
        if truthy(state) && state.as_str() != Some("enabled") {
            return Err(DirectError::new(
                Code::PolicyDenied,
                "Selected model is disabled by Copilot policy.",
            ));
        }
    }
    if let Some(endpoints) = entry.get("supported_endpoints") {
        let list = endpoints
            .as_array()
            .filter(|l| l.iter().all(Value::is_string))
            .ok_or_else(|| DirectError::invalid("Copilot returned invalid endpoint metadata."))?;
        if !list.iter().any(|e| e.as_str() == Some(binding.api.path())) {
            return Err(DirectError::new(
                Code::UnsupportedModel,
                "Copilot catalog contradicts the explicit protocol binding.",
            ));
        }
    }
    let supports = field(entry.get("capabilities"), "supports");
    if let Some(options) = options {
        if options.json_schema && field(supports, "structured_outputs") == Some(&Value::Bool(false))
        {
            return Err(DirectError::new(
                Code::UnsupportedModel,
                "Selected model does not advertise schema support.",
            ));
        }
        if options.reasoning_effort && !field(supports, "reasoning_effort").is_some_and(truthy) {
            return Err(DirectError::new(
                Code::UnsupportedModel,
                "Selected model does not advertise reasoning support.",
            ));
        }
    }
    Ok(())
}

/// Whether the model's entry lists its endpoints (`advertised`) or not.
pub fn endpoint_metadata(data: &Value, model: &str) -> &'static str {
    let entry = data
        .get("data")
        .and_then(Value::as_array)
        .and_then(|l| l.iter().find(|m| m.get("id").and_then(Value::as_str) == Some(model)));
    if entry.and_then(|e| e.get("supported_endpoints")).is_some_and(truthy) {
        "advertised"
    } else {
        "unknown"
    }
}
