//! The reasoning half of the per-turn model policy (was coc
//! `server/executors/chat-turn-policy-resolver.ts`), shared by first turns
//! and follow-ups:
//!
//!   effort = lowest level the model takes, when the caller fixes it
//!          > explicit per-turn effort
//!          > the chat's own (follow-ups)
//!          > provider-scoped persisted default (`models.providers[p].reasoningEfforts`)
//!          > global persisted default, Copilot only (`models.reasoningEfforts`)
//!          > SDK default
//!
//! plus the Copilot long-context tier. A saved preference the model can't
//! take never fails the turn: it runs at the model's own default and the
//! caller logs the warning. coc keeps the model resolution (with its
//! per-path warnings), the config read, the metadata fetch and the
//! per-path reaction to an unsupported per-turn effort.

use serde_json::Value;

use crate::agent_rules::models::long_context_limit;
use crate::ralph::json::Js;
use crate::shared_models::{
    get_supported_reasoning_efforts, resolve_reasoning_selection, ReasoningModelMetadata,
    ReasoningSelectionModel, ResolveReasoningEffortOptions, ResolvedReasoningSelection,
    KNOWN_REASONING_EFFORTS,
};
use crate::transcripts::json::Json;

/// What one turn's reasoning resolution reads.
pub struct ReasoningInput<'a> {
    pub provider: &'a str,
    /// The resolved model (`undefined` is the provider default).
    pub model_id: Option<&'a str>,
    /// Catalog metadata for the model, as JSON.
    pub model: Option<&'a Value>,
    /// The explicit per-turn effort. Left out when nobody picked a
    /// model that has to take it: Copilot's Auto, or no model and its levels
    /// aren't known.
    pub requested_effort: Option<&'a str>,
    /// The chat's own effort, for a message that names none.
    pub chat_effort: Option<&'a str>,
    /// Run at the lowest effort the model takes (project orchestrators).
    pub lowest_effort: bool,
    /// The config file's `models` block; read only without an explicit effort.
    pub models: Option<&'a Value>,
}

#[derive(Debug, PartialEq)]
pub enum ReasoningOutcome {
    Selected {
        selection: ResolvedReasoningSelection,
        long_context: bool,
        /// Set when an effort was ignored.
        warning: Option<String>,
    },
    /// Reasoning selection refused. `recoverable` failures go to the caller's
    /// `onReasoningSelectionError`; the others fail the turn.
    /// `long_context` still applies when the caller recovers.
    Failed {
        message: String,
        requested_effort: Option<String>,
        recoverable: bool,
        long_context: bool,
    },
}

fn object_get<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value?.as_object()?.get(key)
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `resolvePersistedReasoningEffort` on the config's `models` block.
pub fn persisted_effort<'a>(
    provider: &str,
    model_id: Option<&str>,
    models: Option<&'a Value>,
) -> Option<&'a str> {
    let model_id = model_id.filter(|id| !id.is_empty())?;
    let provider_settings = object_get(object_get(models, "providers"), provider);
    let effort_map = if truthy(provider_settings) {
        object_get(provider_settings, "reasoningEfforts")
    } else if provider == "copilot" {
        object_get(models, "reasoningEfforts")
    } else {
        None
    };
    object_get(effort_map, model_id).and_then(Value::as_str)
}

fn selection_model(model: Option<&Value>) -> Result<Option<ReasoningSelectionModel>, String> {
    model
        .filter(|m| !m.is_null())
        .map(|m| serde_json::from_value(m.clone()).map_err(|e| e.to_string()))
        .transpose()
}

fn select(
    model_id: Option<&str>,
    requested: Option<&str>,
    model: Option<&Value>,
) -> Result<ResolvedReasoningSelection, String> {
    resolve_reasoning_selection(&ResolveReasoningEffortOptions {
        model_id: model_id.map(str::to_owned),
        requested_effort: requested.map(str::to_owned),
        model: selection_model(model)?,
    })
}

/// Resolve the turn's reasoning effort and Copilot context tier.
pub fn resolve_reasoning(input: &ReasoningInput) -> ReasoningOutcome {
    // Requested only when the selected Copilot model's catalog metadata
    // advertises a long-context tier. Never sent for other providers.
    let long_context = input.provider == "copilot" && {
        let billing = object_get(input.model, "billing").map(Js::from_value).unwrap_or(Js::Undef);
        !matches!(long_context_limit(&billing), Js::Undef)
    };
    let mut warning = None;
    let selection = if input.lowest_effort {
        let lowest = input
            .model
            .filter(|m| !m.is_null())
            .map(|m| {
                serde_json::from_value::<ReasoningModelMetadata>(m.clone())
                    .map_err(|e| e.to_string())
            })
            .transpose()
            .map(|metadata| {
                let supported =
                    get_supported_reasoning_efforts(metadata.as_ref()).unwrap_or_default();
                KNOWN_REASONING_EFFORTS.into_iter().find(|e| supported.contains(e))
            })
            .and_then(|lowest| select(input.model_id, lowest.map(|e| e.as_str()), input.model));
        match lowest {
            Ok(selection) => selection,
            Err(message) => {
                return ReasoningOutcome::Failed {
                    message,
                    requested_effort: None,
                    recoverable: false,
                    long_context,
                }
            }
        }
    } else {
        let given = |effort: &&str| !effort.is_empty();
        let requested = input.requested_effort.filter(given);
        let saved =
            [input.chat_effort, persisted_effort(input.provider, input.model_id, input.models)];
        let mut selected = None;
        for saved in saved.into_iter().flatten().filter(given).filter(|_| requested.is_none()) {
            match select(input.model_id, Some(saved), input.model) {
                Ok(selection) => {
                    selected = Some(selection);
                    break;
                }
                Err(message) => {
                    warning = Some(format!(
                        "[ChatTurnPolicy] Ignoring saved {} effort \"{saved}\" for {}: {message}",
                        input.provider,
                        input.model_id.unwrap_or("the default model"),
                    ))
                }
            }
        }
        let requested = input.requested_effort.filter(|_| warning.is_none());
        match selected {
            Some(selection) => selection,
            None => match select(input.model_id, requested, input.model).or_else(|message| {
                let known = KNOWN_REASONING_EFFORTS.iter().any(|e| Some(e.as_str()) == requested);
                let unpicked = matches!(input.model_id, None | Some("" | "auto"))
                    && (input.provider == "copilot" || input.model.is_none_or(Value::is_null));
                if !(known && unpicked) {
                    return Err(message);
                }
                warning = Some(format!("[ChatTurnPolicy] Running without an effort: {message}"));
                select(input.model_id, None, input.model)
            }) {
                Ok(selection) => selection,
                Err(message) => {
                    return ReasoningOutcome::Failed {
                        message,
                        requested_effort: requested.map(str::to_owned),
                        recoverable: warning.is_none(),
                        long_context,
                    }
                }
            },
        }
    };
    ReasoningOutcome::Selected { selection, long_context, warning }
}

impl ReasoningOutcome {
    /// The outcome as the wrapper reads it.
    pub fn to_json(&self) -> Json {
        let text = |s: &str| Json::Str(s.to_owned());
        let mut fields = Vec::new();
        match self {
            ReasoningOutcome::Selected { selection, long_context, warning } => {
                if let Some(id) = &selection.model_id {
                    fields.push(("modelId".to_owned(), text(id)));
                }
                if let Some(effort) = selection.reasoning_effort {
                    fields.push(("reasoningEffort".to_owned(), text(effort.as_str())));
                }
                if *long_context {
                    fields.push(("contextTier".to_owned(), text("long_context")));
                }
                if let Some(warning) = warning {
                    fields.push(("warning".to_owned(), text(warning)));
                }
            }
            ReasoningOutcome::Failed { message, requested_effort, recoverable, long_context } => {
                fields.push(("error".to_owned(), text(message)));
                if let Some(effort) = requested_effort {
                    fields.push(("requestedEffort".to_owned(), text(effort)));
                }
                fields.push(("recoverable".to_owned(), Json::Bool(*recoverable)));
                if *long_context {
                    fields.push(("contextTier".to_owned(), text("long_context")));
                }
            }
        }
        Json::Obj(fields)
    }
}
