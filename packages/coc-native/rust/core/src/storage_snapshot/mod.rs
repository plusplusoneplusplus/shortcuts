//! The CoC data directory as the admin export, import and wipe see it
//! (formerly coc's `server/storage/snapshot/*` file helpers): where per-repo
//! files live (`<dataDir>/repos/<repoId>/<file>`, `<dataDir>/blobs/
//! <taskId>.images.json`), the queue and image blob snapshot domains (collect,
//! replace and merge restore), export payload validation, and the deletions a
//! wipe performs. The on-disk formats are unchanged: files are written with
//! `JSON.stringify(value, null, 2)` through a `.tmp` file and a rename, the
//! way coc's `atomicWriteJson` wrote them.
//!
//! Import payloads are arbitrary JSON, so values keep JavaScript semantics
//! ([`json::JsJson`]): truthiness decides what is skipped, template literals
//! name a value in messages, and the `TypeError`s the TypeScript threw for a
//! `null` entry or a non-string repo id are thrown again with the same text.
//! Where the TypeScript reported `JSON.parse`'s own `SyntaxError` message, the
//! result carries the bad text and the wrapper asks `JSON.parse` for it.

pub mod export;
pub mod fs;
pub mod import;
pub mod json;
pub mod layout;
pub mod restore;
pub mod validate;
pub mod wipe;
pub mod wipe_plan;

/// One message of a result: plain text, or `prefix` followed by the message
/// `JSON.parse(text)` throws.
#[derive(Clone, Debug, PartialEq)]
pub enum Message {
    Text(String),
    BadJson { prefix: String, text: String },
}

/// Why a text was left out, in this crate's words.
const NOT_JSON: &str = "it is not valid JSON";

impl Message {
    /// The message where there is no `JSON.parse` to ask.
    pub fn into_text(self) -> String {
        match self {
            Message::Text(text) => text,
            Message::BadJson { prefix, .. } => format!("{prefix}{NOT_JSON}"),
        }
    }
}

/// An exception the TypeScript let escape, with its constructor and message.
#[derive(Clone, Debug, PartialEq)]
pub struct Thrown {
    pub type_error: bool,
    pub message: String,
}

impl Thrown {
    pub fn type_error(message: impl Into<String>) -> Self {
        Thrown { type_error: true, message: message.into() }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Thrown { type_error: false, message: message.into() }
    }
}
