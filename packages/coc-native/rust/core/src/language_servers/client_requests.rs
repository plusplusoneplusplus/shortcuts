//! Built-in answers to the requests a language server sends back to the
//! client (was coc's `server/language-servers/client-requests.ts`):
//! `workspace/configuration` from the definition's own `settings`, and the
//! dynamic registrations a server adds and removes after initialization.
//!
//! Everything here is language-neutral. Values keep their key order
//! ([`Json`]), so an answer reads exactly as the TypeScript's did.

use crate::transcripts::json::Json;

/// Client capabilities sent when a caller does not supply its own, as the
/// JSON text `JSON.stringify` wrote for the TypeScript constant.
///
/// They advertise exactly what the runtime can honor: the built-in request
/// answers, the document synchronization the document layer performs, and
/// the language features of the first release.
pub const DEFAULT_CLIENT_CAPABILITIES: &str = concat!(
    r#"{"general":{"positionEncodings":["utf-16"]},"#,
    r#""workspace":{"configuration":true,"workspaceFolders":true,"didChangeConfiguration":{"dynamicRegistration":true},"#,
    r#""didChangeWatchedFiles":{"dynamicRegistration":true,"relativePatternSupport":true},"semanticTokens":{"refreshSupport":true}},"#,
    r#""window":{"workDoneProgress":true},"#,
    r#""textDocument":{"synchronization":{"dynamicRegistration":true,"didSave":true,"willSave":false,"willSaveWaitUntil":false},"#,
    r#""publishDiagnostics":{"relatedInformation":true,"versionSupport":true},"#,
    r#""hover":{"dynamicRegistration":true,"contentFormat":["markdown","plaintext"]},"#,
    r#""definition":{"dynamicRegistration":true,"linkSupport":true},"#,
    r#""references":{"dynamicRegistration":true},"#,
    r#""completion":{"dynamicRegistration":true,"contextSupport":true,"completionItem":{"snippetSupport":false,"#,
    r#""documentationFormat":["markdown","plaintext"],"resolveSupport":{"properties":["documentation","detail"]}}},"#,
    r#""signatureHelp":{"dynamicRegistration":true,"signatureInformation":{"documentationFormat":["markdown","plaintext"]}},"#,
    r#""semanticTokens":{"dynamicRegistration":true,"requests":{"range":true,"full":{"delta":false}},"#,
    r#""tokenTypes":["namespace","type","class","enum","interface","struct","typeParameter","parameter","variable","#,
    r#""property","enumMember","event","function","method","macro","keyword","modifier","comment","string","number","#,
    r#""regexp","operator","decorator"],"#,
    r#""tokenModifiers":["declaration","definition","readonly","static","deprecated","abstract","async","modification","#,
    r#""documentation","defaultLibrary"],"#,
    r#""formats":["relative"],"overlappingTokenSupport":false,"multilineTokenSupport":false}}}"#,
);

/// `Object.prototype` members a plain object inherits. JavaScript answers
/// them for a missing own key; every one is a function, which a JSON answer
/// carries as `null`.
const PROTOTYPE_MEMBERS: [&str; 11] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
];

/// What a property read found: a JSON value, or something JSON cannot hold
/// (an inherited function), which serializes as `null`.
enum Found {
    Value(Json),
    Function,
}

/// Resolves one `workspace/configuration` item against a settings object.
///
/// `settings` is `None` when the definition has none; `section` is the
/// item's `section`, which only a non-empty string narrows. A missing path is
/// `null`, which the specification defines as "no value".
pub fn resolve_configuration_section(settings: Option<&Json>, section: Option<&Json>) -> Json {
    let Some(settings) = settings else {
        return Json::Null;
    };
    let section = match section {
        Some(Json::Str(section)) if !section.is_empty() => section,
        _ => return settings.clone(),
    };
    let mut current = Found::Value(settings.clone());
    for key in section.split('.') {
        let Found::Value(Json::Obj(entries)) = &current else {
            return Json::Null;
        };
        current = match entries.iter().rev().find(|(k, _)| k == key) {
            Some((_, value)) => Found::Value(value.clone()),
            // `obj.__proto__` is `Object.prototype`: an object with no own
            // keys whose members are functions.
            None if key == "__proto__" => Found::Value(Json::Obj(Vec::new())),
            None if PROTOTYPE_MEMBERS.contains(&key) => Found::Function,
            None => return Json::Null,
        };
    }
    match current {
        Found::Value(value) => value,
        Found::Function => Json::Null,
    }
}

/// The answer to `workspace/configuration`: one value per item, or `[]` when
/// the request carries no item list.
pub fn configuration_response(settings: Option<&Json>, params: Option<&Json>) -> Json {
    let Some(Json::Arr(items)) = params.and_then(|params| params.get("items")) else {
        return Json::Arr(Vec::new());
    };
    Json::Arr(
        items
            .iter()
            .map(|item| resolve_configuration_section(settings, item.get("section")))
            .collect(),
    )
}

/// A capability the server registered after initialization.
#[derive(Clone, Debug, PartialEq)]
pub struct DynamicRegistration {
    pub id: String,
    pub method: String,
    /// `None` when the server sent no `registerOptions`.
    pub register_options: Option<Json>,
}

impl DynamicRegistration {
    /// `{ id, method, registerOptions }`, without an absent `registerOptions`
    /// (it was `undefined`, which JSON drops).
    pub fn to_json(&self) -> Json {
        let mut entries = vec![
            ("id".to_owned(), Json::Str(self.id.clone())),
            ("method".to_owned(), Json::Str(self.method.clone())),
        ];
        if let Some(options) = &self.register_options {
            entries.push(("registerOptions".to_owned(), options.clone()));
        }
        Json::Obj(entries)
    }
}

/// The registrations collected from one connection, in registration order.
/// A repeated id keeps its first position and takes the new value, like a
/// JavaScript `Map`.
#[derive(Clone, Debug, Default)]
pub struct Registrations(pub Vec<DynamicRegistration>);

impl Registrations {
    /// True when the server registered `method` dynamically.
    pub fn has(&self, method: &str) -> bool {
        self.0.iter().any(|registration| registration.method == method)
    }

    /// Drops every registration; true when there were any.
    pub fn reset(&mut self) -> bool {
        let changed = !self.0.is_empty();
        self.0.clear();
        changed
    }

    /// Applies `client/registerCapability`; true when the set changed.
    pub fn register(&mut self, params: Option<&Json>) -> bool {
        let Some(Json::Arr(entries)) = params.and_then(|params| params.get("registrations")) else {
            return false;
        };
        let mut changed = false;
        for entry in entries {
            let (Some(Json::Str(id)), Some(Json::Str(method))) =
                (entry.get("id"), entry.get("method"))
            else {
                continue;
            };
            let registration = DynamicRegistration {
                id: id.clone(),
                method: method.clone(),
                register_options: entry.get("registerOptions").cloned(),
            };
            match self.0.iter_mut().find(|existing| existing.id == *id) {
                Some(existing) => *existing = registration,
                None => self.0.push(registration),
            }
            changed = true;
        }
        changed
    }

    /// Applies `client/unregisterCapability`; true when the set changed.
    ///
    /// The specification spells the field `unregisterations`; some servers
    /// send the corrected spelling, so both are accepted.
    pub fn unregister(&mut self, params: Option<&Json>) -> bool {
        let misspelled = params.and_then(|params| params.get("unregisterations"));
        let entries = match misspelled {
            Some(Json::Arr(entries)) => entries,
            _ => match params.and_then(|params| params.get("unregistrations")) {
                Some(Json::Arr(entries)) => entries,
                _ => return false,
            },
        };
        let mut changed = false;
        for entry in entries {
            if let Some(Json::Str(id)) = entry.get("id") {
                let before = self.0.len();
                self.0.retain(|registration| registration.id != *id);
                changed |= self.0.len() != before;
            }
        }
        changed
    }

    /// The registrations as a JSON array.
    pub fn to_json(&self) -> Json {
        Json::Arr(self.0.iter().map(DynamicRegistration::to_json).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_capabilities_parse() {
        let parsed = Json::parse(DEFAULT_CLIENT_CAPABILITIES).expect("valid JSON");
        assert_eq!(parsed.stringify(), DEFAULT_CLIENT_CAPABILITIES);
    }

    #[test]
    fn prototype_members_read_as_null() {
        let settings = Json::parse(r#"{"a":{"b":1}}"#).unwrap();
        let section = Json::Str("toString".into());
        assert_eq!(resolve_configuration_section(Some(&settings), Some(&section)), Json::Null);
        let section = Json::Str("__proto__".into());
        assert_eq!(
            resolve_configuration_section(Some(&settings), Some(&section)),
            Json::Obj(Vec::new())
        );
    }
}
