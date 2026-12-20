use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum ReasoningEffort {
    Low,
    Medium,
    High,
    Xhigh,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum DeliveryMode {
    Immediate,
    Enqueue,
}

pub const KNOWN_REASONING_EFFORTS: [ReasoningEffort; 4] =
    [ReasoningEffort::Low, ReasoningEffort::Medium, ReasoningEffort::High, ReasoningEffort::Xhigh];

impl ReasoningEffort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        KNOWN_REASONING_EFFORTS.into_iter().find(|effort| effort.as_str() == value)
    }
}

/// Long-context support requires a positive contextMax.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelBillingTokenPricesLongContext {
    pub context_max: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelBillingTokenPrices {
    pub long_context: Option<ModelBillingTokenPricesLongContext>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelBilling {
    pub multiplier: Option<f64>,
    pub token_prices: Option<ModelBillingTokenPrices>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelPolicy {
    pub state: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelSupports {
    pub vision: bool,
    pub reasoning_effort: bool,
    #[serde(rename = "reasoning_effort")]
    #[cfg_attr(feature = "napi", napi(js_name = "reasoning_effort"))]
    pub raw_reasoning_efforts: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelLimits {
    #[cfg_attr(feature = "napi", napi(js_name = "max_context_window_tokens"))]
    pub max_context_window_tokens: f64,
    #[cfg_attr(feature = "napi", napi(js_name = "max_prompt_tokens"))]
    pub max_prompt_tokens: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelCapabilities {
    pub family: Option<String>,
    pub supports: ModelSupports,
    pub limits: ModelLimits,
}

/// Model catalog contract shared with the dashboard, independent of the SDK.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub capabilities: ModelCapabilities,
    pub policy: Option<ModelPolicy>,
    pub billing: Option<ModelBilling>,
    pub supported_reasoning_efforts: Option<Vec<String>>,
    pub default_reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ReasoningModelSupports {
    pub reasoning_effort: Option<bool>,
    #[serde(rename = "reasoning_effort")]
    #[cfg_attr(feature = "napi", napi(js_name = "reasoning_effort", ts_type = "unknown"))]
    pub raw_reasoning_efforts: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ReasoningModelCapabilities {
    pub family: Option<String>,
    pub supports: Option<ReasoningModelSupports>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ReasoningModelMetadata {
    pub capabilities: Option<ReasoningModelCapabilities>,
    #[cfg_attr(feature = "napi", napi(ts_type = "unknown"))]
    pub supported_reasoning_efforts: Option<Value>,
}

/// Selection reads only reasoning metadata; unrelated catalog fields may be absent.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ReasoningSelectionModel {
    pub id: Option<String>,
    pub capabilities: Option<ReasoningModelCapabilities>,
    #[cfg_attr(feature = "napi", napi(ts_type = "unknown"))]
    pub supported_reasoning_efforts: Option<Value>,
    #[cfg_attr(feature = "napi", napi(ts_type = "unknown"))]
    pub default_reasoning_effort: Option<Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ResolveReasoningEffortOptions {
    pub model_id: Option<String>,
    #[cfg_attr(feature = "napi", napi(ts_type = "'low' | 'medium' | 'high' | 'xhigh'"))]
    pub requested_effort: Option<String>,
    #[cfg_attr(feature = "napi", napi(ts_type = "ModelInfo"))]
    pub model: Option<ReasoningSelectionModel>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ResolvedReasoningSelection {
    pub model_id: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
}

fn normalize(values: Option<&Value>) -> Option<Vec<ReasoningEffort>> {
    Some(normalize_known(values?.as_array()?.iter().filter_map(Value::as_str)))
}

fn normalize_known<'a>(values: impl Iterator<Item = &'a str>) -> Vec<ReasoningEffort> {
    let mut normalized = Vec::new();
    for value in values {
        if let Some(effort) = ReasoningEffort::parse(value) {
            if !normalized.contains(&effort) {
                normalized.push(effort);
            }
        }
    }
    normalized
}

/// An SDK opt-out wins over raw provider levels; an empty array is authoritative.
pub fn get_supported_reasoning_efforts(
    model: Option<&ReasoningModelMetadata>,
) -> Option<Vec<ReasoningEffort>> {
    let model = model?;
    let supports =
        model.capabilities.as_ref().and_then(|capabilities| capabilities.supports.as_ref());
    supported_efforts(supports, model.supported_reasoning_efforts.as_ref())
}

fn supported_efforts(
    supports: Option<&ReasoningModelSupports>,
    contract: Option<&Value>,
) -> Option<Vec<ReasoningEffort>> {
    if supports.is_some_and(|supports| supports.reasoning_effort == Some(false)) {
        return Some(Vec::new());
    }
    normalize(supports.and_then(|supports| supports.raw_reasoning_efforts.as_ref()))
        .or_else(|| normalize(contract))
}

impl ReasoningSelectionModel {
    fn supports(&self) -> Option<&ReasoningModelSupports> {
        self.capabilities.as_ref().and_then(|capabilities| capabilities.supports.as_ref())
    }
}

pub fn resolve_reasoning_effort(
    options: &ResolveReasoningEffortOptions,
) -> Result<Option<ReasoningEffort>, String> {
    let model = options.model.as_ref();
    let supported = model.and_then(|model| {
        supported_efforts(model.supports(), model.supported_reasoning_efforts.as_ref())
    });
    if let Some(requested) = &options.requested_effort {
        let Some(effort) = ReasoningEffort::parse(requested) else {
            return Err(format!(
                "Unsupported reasoning effort \"{requested}\" requested for model \"{}\". Known efforts: {}",
                options.model_id.as_deref().unwrap_or("unknown"),
                KNOWN_REASONING_EFFORTS.map(ReasoningEffort::as_str).join(", "),
            ));
        };
        if supported.as_ref().is_some_and(|supported| supported.contains(&effort)) {
            return Ok(Some(effort));
        }
        let supported = match &supported {
            None => "unknown".into(),
            Some(values) if values.is_empty() => "none".into(),
            Some(values) => {
                values.iter().map(|effort| effort.as_str()).collect::<Vec<_>>().join(", ")
            }
        };
        return Err(format!(
            "Unsupported reasoning effort \"{requested}\" requested for model \"{}\". Supported efforts: {supported}",
            options.model_id.as_deref().or_else(|| model.and_then(|model| model.id.as_deref())).unwrap_or("unknown"),
        ));
    }
    let Some(supported) = supported.filter(|supported| !supported.is_empty()) else {
        return Ok(None);
    };
    if let Some(default) = model
        .and_then(|model| model.default_reasoning_effort.as_ref())
        .and_then(Value::as_str)
        .and_then(ReasoningEffort::parse)
        .filter(|effort| supported.contains(effort))
    {
        return Ok(Some(default));
    }
    if supported.len() == 1 {
        return Ok(supported.first().copied());
    }
    Ok([ReasoningEffort::High, ReasoningEffort::Medium]
        .into_iter()
        .find(|effort| supported.contains(effort))
        .or_else(|| supported.first().copied()))
}

pub fn resolve_reasoning_selection(
    options: &ResolveReasoningEffortOptions,
) -> Result<ResolvedReasoningSelection, String> {
    let reasoning_effort = resolve_reasoning_effort(options)?;
    let model = options.model.as_ref();
    let raw = normalize(
        model
            .and_then(ReasoningSelectionModel::supports)
            .and_then(|supports| supports.raw_reasoning_efforts.as_ref()),
    );
    if let (Some(effort), Some(id), Some(raw)) =
        (reasoning_effort, options.model_id.as_deref().filter(|id| !id.is_empty()), raw.as_ref())
    {
        if raw.contains(&effort) {
            if let Some(family) = model
                .and_then(|model| model.capabilities.as_ref())
                .and_then(|capabilities| capabilities.family.as_ref())
                .filter(|family| !family.is_empty() && *family != id)
            {
                return Ok(ResolvedReasoningSelection {
                    model_id: Some(family.clone()),
                    reasoning_effort,
                });
            }
            if raw.len() == 1 {
                if let Some(base) = strip_suffix(id, effort) {
                    return Ok(ResolvedReasoningSelection {
                        model_id: Some(base.into()),
                        reasoning_effort,
                    });
                }
            }
        }
    }
    let opted_out = model
        .and_then(ReasoningSelectionModel::supports)
        .is_some_and(|supports| supports.reasoning_effort == Some(false));
    if raw.is_none() && !opted_out {
        if let Some(id) = options.model_id.as_deref() {
            for effort in KNOWN_REASONING_EFFORTS {
                if let Some(base) = strip_suffix(id, effort) {
                    return Ok(ResolvedReasoningSelection {
                        model_id: Some(base.into()),
                        reasoning_effort: Some(effort),
                    });
                }
            }
        }
    }
    Ok(ResolvedReasoningSelection { model_id: options.model_id.clone(), reasoning_effort })
}

fn strip_suffix(id: &str, effort: ReasoningEffort) -> Option<&str> {
    id.strip_suffix(&format!("-{}", effort.as_str())).filter(|base| !base.is_empty())
}
