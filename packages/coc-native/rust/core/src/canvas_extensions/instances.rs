//! Saved instances: a `copilot-extension` canvas's content is the durable
//! identity and reopen input of one instance.

use super::generated::JSON_SYNTAX_CODE;
use super::{hex, Failure, Owner};
use crate::canvas::{js, CanvasStore};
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

/// One canvas record and the instance it holds.
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub canvas: Json,
    pub instance: Json,
}

impl Record {
    pub fn id(&self) -> &str {
        js::str_of(self.canvas.get("id")).unwrap_or_default()
    }

    pub fn extension_key(&self) -> &str {
        js::str_of(self.instance.get("extensionKey")).unwrap_or_default()
    }

    pub fn closed(&self) -> bool {
        js::truthy(self.instance.get("closed"))
    }

    /// `{ canvas, instance }`.
    pub fn into_json(self) -> Json {
        Json::Obj(vec![("canvas".into(), self.canvas), ("instance".into(), self.instance)])
    }
}

/// The instance a canvas record holds.
pub fn read_instance(canvas: &Json) -> Result<Json, Failure> {
    let field = |key: &str| js::str_of(canvas.get(key)).unwrap_or_default();
    match check_instance(field("type"), field("content")) {
        InstanceCheck::Valid(instance) => Ok(instance),
        InstanceCheck::NotExtension => Err(Failure::error("Not a Copilot extension canvas")),
        InstanceCheck::Invalid => {
            Err(Failure::error(format!("Invalid canvas extension record: {}", field("id"))))
        }
        InstanceCheck::Syntax => Err(Failure {
            class: "SyntaxError",
            code: Some(JSON_SYNTAX_CODE.into()),
            message: field("content").to_owned(),
        }),
    }
}

/// Every extension canvas of a conversation, newest first.
pub fn list_instances(store: &CanvasStore, owner: &Owner) -> Result<Vec<Record>, Failure> {
    store
        .list_runtimes(&owner.workspace_id, Some(&owner.process_id))?
        .iter()
        .filter(|canvas| js::str_of(canvas.get("type")) == Some(EXTENSION_CANVAS_TYPE))
        .map(|descriptor| {
            let id = js::str_of(descriptor.get("id")).unwrap_or_default();
            let canvas = store
                .get_canvas(&owner.workspace_id, id)?
                .ok_or_else(|| Failure::error(format!("Canvas disappeared: {id}")))?;
            let instance = read_instance(&canvas)?;
            Ok(Record { canvas, instance })
        })
        .collect()
}

/// The saved instance an open request means: the named one, else the
/// conversation's instance of that canvas (an open one first, then the most
/// recently updated). Older duplicates stay reopenable by id.
pub fn resolve_instance(
    store: &CanvasStore,
    owner: &Owner,
    extension_key: &str,
    canvas_id: &str,
    instance_id: Option<&str>,
) -> Result<Option<Record>, Failure> {
    let field = |record: &Record, key: &str| record.instance.get(key).cloned();
    let same_canvas = |record: &Record| {
        record.extension_key() == extension_key
            && field(record, "canvasId") == Some(Json::Str(canvas_id.to_owned()))
    };
    let mut saved = list_instances(store, owner)?;
    if let Some(instance_id) = instance_id {
        let named = |r: &Record| field(r, "instanceId") == Some(Json::Str(instance_id.to_owned()));
        if let Some(index) = saved.iter().position(named) {
            if !same_canvas(&saved[index]) {
                return Err(Failure::error("Canvas instance belongs to another canvas"));
            }
            return Ok(Some(saved.swap_remove(index)));
        }
    }
    saved.retain(same_canvas);
    let index = saved.iter().position(|record| !record.closed()).unwrap_or(0);
    Ok(saved.into_iter().nth(index))
}

/// Remove the records of every package generated for `owner`; their ids.
pub fn delete_generated_records(
    store: &CanvasStore,
    owner: &Owner,
) -> Result<Vec<String>, Failure> {
    let prefix = generated_key_prefix(owner);
    let mut deleted = Vec::new();
    for record in list_instances(store, owner)? {
        if record.extension_key().starts_with(&prefix) {
            store.delete_canvas(&owner.workspace_id, record.id())?;
            deleted.push(record.id().to_owned());
        }
    }
    Ok(deleted)
}
