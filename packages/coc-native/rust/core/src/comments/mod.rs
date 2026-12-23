//! Comment logic behind coc's CommentService, ported from
//! `packages/coc/src/server/comments/*.ts`:
//!
//! - [`ops`]: the edits every comment kind shares (update, delete, replies,
//!   the Ask AI reply) as operations on a target's comment list;
//! - [`page`], [`page_store`] and [`page_service`]: web page comments
//!   (`kind=page`): request parsing, the chat message, the per-chat JSON file
//!   with screenshots, and its operations by name for the store's owner;
//! - [`stored`]: task file and diff comments (`kind=file`, `kind=diff`): their
//!   records, request checks, counts and "Resolve with AI" runs;
//! - [`relocate`]: where a task comment's text went when its file changed;
//! - [`ask_ai`]: the Ask AI prompts of every kind;
//! - [`items`]: task, diff and note comments as `ResolveCommentItem`s, and the
//!   task input of a "Resolve with AI" chat.
//!
//! coc keeps the kind dispatch, the Ask AI call and the chat send, which run
//! through JavaScript callbacks. Values are [`JsJson`], so key order, UTF-16
//! lengths and number text match what V8 did.
//!
//! `rust/core/tests/fixtures/comments/golden.json` and
//! `rust/core/tests/fixtures/task_comments/golden.json` pin the TypeScript
//! this replaced.

pub mod ask_ai;
pub mod items;
pub mod ops;
pub mod page;
pub mod page_service;
pub mod page_store;
pub mod relocate;
pub mod stored;

use crate::storage_snapshot::json::utf16;
pub use crate::storage_snapshot::json::JsJson;

/// `String.prototype.trim` on UTF-16 code units.
pub(crate) fn trim_units(units: &[u16]) -> &[u16] {
    let ws = |u: &u16| {
        matches!(
            *u,
            0x09 | 0x0A | 0x0B | 0x0C | 0x0D | 0x20 | 0xA0 | 0x1680 | 0x2000
                ..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF
        )
    };
    let start = units.iter().position(|u| !ws(u)).unwrap_or(units.len());
    let end = units.iter().rposition(|u| !ws(u)).map_or(start, |i| i + 1);
    &units[start..end]
}

/// `value` as a string, or `None`.
pub(crate) fn str_of(value: Option<&JsJson>) -> Option<&[u16]> {
    value.and_then(JsJson::as_units)
}

/// A string value from Rust text.
pub(crate) fn s(text: &str) -> JsJson {
    JsJson::Str(utf16(text))
}

/// `a === b` for a string value and Rust text.
pub(crate) fn is_str(value: Option<&JsJson>, text: &str) -> bool {
    str_of(value).is_some_and(|units| units.iter().copied().eq(text.encode_utf16()))
}
