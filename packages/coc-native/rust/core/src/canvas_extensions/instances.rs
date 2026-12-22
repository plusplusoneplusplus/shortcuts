//! `instance-records.ts`'s record check: a `copilot-extension` canvas's
//! content is the durable identity and reopen input of one instance.

use super::{hex, Owner};
use crate::canvas::js;
use crate::transcripts::json::Json;

pub const EXTENSION_CANVAS_TYPE: &str = "copilot-extension";

/// What `readCanvasExtensionInstance` does with a record.
#[derive(Clone, Debug, PartialEq)]
pub enum InstanceCheck {
    /// The parsed instance (V8 key order).
    Valid(Json),
    /// Throws `Not a Copilot extension canvas`.
    NotExtension,
    /// `JSON.parse` throws; the caller asks it for its message.
    Syntax,
    /// Throws `Invalid canvas extension record: <id>`.
    Invalid,
}

fn non_empty_str(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Str(s)) if !s.is_empty())
}

/// The field checks, on a parsed value.
pub fn is_valid_instance(value: &Json) -> bool {
    if !value.is_object() {
        return false;
    }
    if !non_empty_str(value.get("extensionKey"))
        || !non_empty_str(value.get("canvasId"))
        || !non_empty_str(value.get("instanceId"))
        || !matches!(value.get("title"), Some(Json::Str(_)))
    {
        return false;
    }
    if !matches!(value.get("closed"), None | Some(Json::Bool(_))) {
        return false;
    }
    if let Some(reload) = value.get("runtimeReload") {
        if !reload.is_object()
            || !non_empty_str(reload.get("id"))
            || !matches!(reload.get("error"), None | Some(Json::Str(_)))
        {
            return false;
        }
    }
    matches!(value.get("input"), None | Some(Json::Obj(_)))
}

/// `readCanvasExtensionInstance({ type, content })`.
pub fn check_instance(canvas_type: &str, content: &str) -> InstanceCheck {
    if canvas_type != EXTENSION_CANVAS_TYPE {
        return InstanceCheck::NotExtension;
    }
    match js::parse(content) {
        None => InstanceCheck::Syntax,
        Some(value) if is_valid_instance(&value) => InstanceCheck::Valid(value),
        Some(_) => InstanceCheck::Invalid,
    }
}

/// The extension-key prefix of every package generated for `owner`.
pub fn generated_key_prefix(owner: &Owner) -> String {
    format!("generated/{}/{}/", owner.workspace_id, hex(owner.process_id.as_bytes()))
}
