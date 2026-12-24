//! The pure logic of the CoC Ralph loop (was `packages/coc/src/server/ralph/portable`
//! and `synthesis-prompt.ts`): signal, question-batch, final-check and submit
//! result parsing, the progress journal grammar, the stagnation classifier,
//! every Ralph prompt, and the iteration / final-check decisions.
//!
//! Results are built as [`json::Js`] trees and rendered the way
//! `JSON.stringify` renders the TypeScript objects, keys in the same order. A
//! key the TypeScript set to `undefined` renders as `{"$undefined":true}` so
//! the wrapper can restore it (it matters where records are spread).
//!
//! Malformed agent JSON is reported with the JavaScript engine's own
//! `JSON.parse` message, which the caller supplies through a
//! [`JsonErrorText`] callback: the wording belongs to the engine, not to us.

pub mod classifier;
pub mod final_check;
pub mod grilling;
pub mod groups;
pub mod iteration;
pub mod json;
pub mod needs_input;
pub mod progress;
pub mod prompts;
pub mod run;
pub mod session_store;
pub mod signal;
pub mod submit;
pub mod tasks;
pub mod text;

/// Returns `JSON.parse(raw)`'s error message for agent JSON serde rejected.
pub type JsonErrorText<'a> = &'a mut dyn FnMut(&str) -> String;

/// An input the host hands over as JSON text.
pub trait FromInputJson: Sized {
    fn from_input_json(json: &str) -> Result<Self, String>;
}

impl<T: serde::de::DeserializeOwned> FromInputJson for T {
    fn from_input_json(json: &str) -> Result<Self, String> {
        serde_json::from_str(json).map_err(|e| format!("invalid Ralph input: {e}"))
    }
}

#[cfg(test)]
mod tests;
