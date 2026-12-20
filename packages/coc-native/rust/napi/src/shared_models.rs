use coc_native_core::shared_models::{
    self as core, ReasoningEffort, ReasoningModelMetadata, ResolveReasoningEffortOptions,
    ResolvedReasoningSelection,
};
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi]
pub fn known_reasoning_efforts() -> Vec<ReasoningEffort> {
    core::KNOWN_REASONING_EFFORTS.to_vec()
}

#[napi]
pub fn get_supported_reasoning_efforts(
    model: Option<ReasoningModelMetadata>,
) -> Option<Vec<ReasoningEffort>> {
    core::get_supported_reasoning_efforts(model.as_ref())
}

#[napi]
pub fn resolve_reasoning_effort(
    options: ResolveReasoningEffortOptions,
) -> Result<Option<ReasoningEffort>> {
    core::resolve_reasoning_effort(&options)
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

#[napi]
pub fn resolve_reasoning_selection(
    options: ResolveReasoningEffortOptions,
) -> Result<ResolvedReasoningSelection> {
    core::resolve_reasoning_selection(&options)
        .map_err(|message| Error::new(Status::InvalidArg, message))
}
