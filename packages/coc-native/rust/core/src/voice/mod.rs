//! Voice dictation: the rules that clean up what the speech engine heard, the
//! AI pass's prompt and edit checks, and the local engines (whisper.cpp's
//! `whisper-cli` and warm `whisper-server`, Foundry Local) with their model
//! downloads and one-click install.
//!
//! Ported from `packages/coc/src/server/voice`; the server's `voice-ops.ts`
//! keeps the configuration, the RPC error codes and the AI call itself, which
//! stays on the provider path. Text rules keep JavaScript semantics: lengths
//! and slices count UTF-16 units, and the patterns run through `regress` with
//! the flags the TypeScript used. Golden: `tests/fixtures/voice/golden.json`.

pub mod dictation;
pub mod dictation_ai;
pub mod engine;
pub mod foundry;
pub mod install;
pub(crate) mod js;
pub mod models;
pub(crate) mod proc;
pub mod server;
pub mod whisper;

pub use dictation::{
    apply_dictation_fixes, diff_dictation_fixes, extract_dictation_terms, is_code_like_term,
    phonetic_key, whisper_prompt_with_terms, DictationFixStore, LearnedFix, LEARNED_FIX_MIN_COUNT,
    MAX_DICTATION_TERMS,
};
pub use dictation_ai::{
    apply_dictation_edits, build_dictation_fix_prompt, parse_dictation_edits, sounds_alike,
    DictationEdit, DICTATION_AI_MAX_TEXT_CHARS, DICTATION_AI_TIMEOUT_MS,
};
