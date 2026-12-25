//! N-API binding for the dictation AI pass (`core::voice::dictation_ai`): its
//! prompt and edit checks, for the model call that stays with Node's
//! providers. All else in `core::voice` runs in coc-server. `src/voice.ts`
//! wraps it.

use coc_native_core::voice::{self, dictation_ai};
use napi_derive::napi;

#[napi(object)]
pub struct VoiceDictationEdit {
    pub find: String,
    pub replace: String,
}

/// The AI pass's prompt for `text`.
#[napi]
pub fn build_dictation_fix_prompt(
    text: String,
    context: Option<String>,
    terms: Vec<String>,
) -> String {
    voice::build_dictation_fix_prompt(&text, context.as_deref(), &terms)
}

/// The edits in the model's reply; none when it is not the JSON asked for.
#[napi]
pub fn parse_dictation_edits(reply: String) -> Vec<VoiceDictationEdit> {
    voice::parse_dictation_edits(&reply)
        .into_iter()
        .map(|e| VoiceDictationEdit { find: e.find, replace: e.replace })
        .collect()
}

/// `text` with the safe edits applied; the rest skipped.
#[napi]
pub fn apply_dictation_edits(text: String, edits: Vec<VoiceDictationEdit>) -> String {
    let edits: Vec<dictation_ai::DictationEdit> = edits
        .into_iter()
        .map(|e| dictation_ai::DictationEdit { find: e.find, replace: e.replace })
        .collect();
    voice::apply_dictation_edits(&text, &edits)
}
