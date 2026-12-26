//! Text helpers: version comparison, `{{variable}}` templates, message
//! previews, final-reply text and moving large pastes to files.

pub(crate) use coc_base::js_text::is_js_space;
pub use coc_base::js_text::{js_trim, js_trim_start};

pub mod final_reply;
pub mod paste;
pub mod preview;
pub mod template;
pub mod version;

// ECMAScript whitespace differs from Rust's Unicode whitespace (BOM, NEL).
