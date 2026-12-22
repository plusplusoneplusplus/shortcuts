//! The definition schema: field-level validation with the messages settings
//! shows, and the normalized definition a valid entry becomes.
//!
//! Messages, their order and the normalized output are those of the zod 4
//! schema this replaced: fields are checked in schema order, unknown fields
//! are dropped, text fields marked trimmed are `String.prototype.trim`med,
//! and extension keys are stored lowercase with a leading dot.

use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::Value;

use crate::transcripts::turns::js_trim;

use super::ordered::{raw, OrderedObject};

/// A single field-level failure, addressed by dotted path (`args.1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DefinitionError {
    pub field: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub enum DefinitionValidation {
    Ok(OrderedObject),
    Invalid(Vec<DefinitionError>),
}

#[derive(Debug, Clone, Default)]
pub struct DefinitionsValidation {
    pub definitions: Vec<OrderedObject>,
    pub errors: Vec<DefinitionError>,
}

const ID_MESSAGE: &str =
    "Id must start with a letter or digit and use only a-z, 0-9, dot, dash, underscore";

/// Characters that mean the command was written as a shell command line.
const SHELL_METACHARACTERS: [char; 11] = [';', '&', '|', '<', '>', '`', '$', '\'', '"', '\n', '\r'];

/// A sign rule and the message for a number that breaks it.
type SignCheck<'a> = (fn(f64) -> bool, &'a str);

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn invalid_type(expected: &str, value: Option<&Value>) -> String {
    format!("Invalid input: expected {expected}, received {}", received(value))
}

struct Checker {
    errors: Vec<DefinitionError>,
}

impl Checker {
    fn push(&mut self, field: impl Into<String>, message: impl Into<String>) {
        self.errors.push(DefinitionError { field: field.into(), message: message.into() });
    }

    /// `z.string().trim().min(1, empty)`: the trimmed text, or `None` after
    /// reporting.
    fn trimmed(&mut self, field: &str, value: Option<&Value>, empty: &str) -> Option<String> {
        let Some(Value::String(text)) = value else {
            self.push(field, invalid_type("string", value));
            return None;
        };
        let trimmed = js_trim(text);
        if trimmed.is_empty() {
            self.push(field, empty);
            return None;
        }
        Some(trimmed.to_owned())
    }

    /// `z.array(item)` with an optional `.min(1, empty)`.
    fn array(
        &mut self,
        field: &str,
        value: Option<&Value>,
        empty: Option<&str>,
        mut item: impl FnMut(&mut Self, &str, &Value) -> Option<String>,
    ) -> Option<Vec<String>> {
        let Some(Value::Array(items)) = value else {
            self.push(field, invalid_type("array", value));
            return None;
        };
        let before = self.errors.len();
        let out: Vec<Option<String>> = items
            .iter()
            .enumerate()
            .map(|(index, entry)| item(self, &format!("{field}.{index}"), entry))
            .collect();
        if let (Some(message), true) = (empty, items.is_empty()) {
            self.push(field, message);
        }
        if self.errors.len() != before {
            return None;
        }
        Some(out.into_iter().flatten().collect())
    }

    /// `z.number().int(whole)` plus an optional sign check. A fraction stops
    /// at the whole-number message; an integer past the safe range reports it
    /// and still runs the sign check, as zod does.
    fn integer(&mut self, field: &str, value: &Value, whole: &str, sign: Option<SignCheck<'_>>) {
        let Some(number) = value.as_f64().filter(|_| value.is_number()) else {
            self.push(field, invalid_type("number", Some(value)));
            return;
        };
        if number.fract() != 0.0 {
            self.push(field, whole);
            return;
        }
        if number.abs() > MAX_SAFE_INTEGER {
            self.push(field, whole);
        }
        if let Some((ok, message)) = sign {
            if !ok(number) {
                self.push(field, message);
            }
        }
    }

    fn boolean(&mut self, field: &str, value: &Value) {
        if !value.is_boolean() {
            self.push(field, invalid_type("boolean", Some(value)));
        }
    }
}

fn is_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn trimmed_item<'a>(
    empty: &'a str,
) -> impl FnMut(&mut Checker, &str, &Value) -> Option<String> + 'a {
    move |checker, field, entry| checker.trimmed(field, Some(entry), empty)
}

/// Validate one definition given as JSON text.
pub fn validate_definition(text: &str) -> DefinitionValidation {
    let not_object = || {
        DefinitionValidation::Invalid(vec![DefinitionError {
            field: String::new(),
            message: "Definition must be a JSON object".to_owned(),
        }])
    };
    let Ok(raw_object) = serde_json::from_str::<OrderedObject>(text) else {
        return not_object();
    };
    let value = |key: &str| -> Option<Value> {
        raw_object.get(key).map(|raw| serde_json::from_str(raw.get()).unwrap_or(Value::Null))
    };
    let mut c = Checker { errors: Vec::new() };
    let mut out = OrderedObject::default();

    let id = value("id");
    match &id {
        Some(Value::String(text)) if is_id(text) => out.set("id", raw(text)),
        Some(Value::String(_)) => c.push("id", ID_MESSAGE),
        other => c.push("id", invalid_type("string", other.as_ref())),
    }
    if let Some(name) =
        c.trimmed("displayName", value("displayName").as_ref(), "Display name is required")
    {
        out.set("displayName", raw(&name));
    }
    if let Some(ids) = c.array(
        "languageIds",
        value("languageIds").as_ref(),
        Some("At least one language id is required"),
        trimmed_item("Language id cannot be empty"),
    ) {
        out.set("languageIds", raw(&ids));
    }
    if let Some(patterns) = c.array(
        "filePatterns",
        value("filePatterns").as_ref(),
        Some("At least one file pattern is required"),
        trimmed_item("File pattern cannot be empty"),
    ) {
        out.set("filePatterns", raw(&patterns));
    }
    if let Some(command) = c.trimmed("command", value("command").as_ref(), "Command is required") {
        if command.contains(SHELL_METACHARACTERS) {
            c.push("command", "Command must be an executable, not a shell command line");
        } else {
            out.set("command", raw(&command));
        }
    }
    if let Some(args) = c.array("args", value("args").as_ref(), None, |c, field, entry| {
        let Value::String(arg) = entry else {
            c.push(field, invalid_type("string", Some(entry)));
            return None;
        };
        if arg.contains(['\n', '\r']) {
            c.push(field, "Argument cannot contain a line break");
            return None;
        }
        Some(arg.clone())
    }) {
        out.set("args", raw(&args));
    }
    if let Some(markers) = c.array(
        "rootMarkers",
        value("rootMarkers").as_ref(),
        None,
        trimmed_item("Root marker cannot be empty"),
    ) {
        out.set("rootMarkers", raw(&markers));
    }
    if let Some(field_raw) = raw_object.get("extensionLanguageIds") {
        match serde_json::from_str::<OrderedObject>(field_raw.get()) {
            Ok(map) => {
                let before = c.errors.len();
                let mut normalized = OrderedObject::default();
                for (extension, language) in &map.0 {
                    let language: Value =
                        serde_json::from_str(language.get()).unwrap_or(Value::Null);
                    let field = format!("extensionLanguageIds.{extension}");
                    if let Some(language) =
                        c.trimmed(&field, Some(&language), "Language id cannot be empty")
                    {
                        let lower = extension.to_lowercase();
                        let key =
                            if extension.starts_with('.') { lower } else { format!(".{lower}") };
                        normalized.set(&key, raw(&language));
                    }
                }
                if c.errors.len() == before {
                    out.set("extensionLanguageIds", raw(&normalized));
                }
            }
            Err(_) => {
                let parsed: Value = serde_json::from_str(field_raw.get()).unwrap_or(Value::Null);
                c.push("extensionLanguageIds", invalid_type("record", Some(&parsed)));
            }
        }
    }
    for key in ["initializationOptions", "settings"] {
        if let Some(json) = raw_object.get(key) {
            out.set(key, json.to_owned());
        }
    }
    if let Some(priority) = value("priority") {
        check_number(
            &mut c,
            &mut out,
            &raw_object,
            "priority",
            &priority,
            "Priority must be a whole number",
            None,
        );
    }
    if let Some(scope) = value("sessionScope") {
        if matches!(scope.as_str(), Some("editing-session" | "workspace")) {
            out.set("sessionScope", raw(&scope));
        } else {
            c.push(
                "sessionScope",
                "Invalid option: expected one of \"editing-session\"|\"workspace\"",
            );
        }
    }
    let limits: [(&str, &str, Option<SignCheck>); 3] = [
        (
            "maxSessions",
            "Session limit must be a whole number",
            Some((|n| n > 0.0, "Session limit must be positive")),
        ),
        (
            "requestTimeoutMs",
            "Request timeout must be a whole number",
            Some((|n| n > 0.0, "Request timeout must be positive")),
        ),
        (
            "idleTimeoutMs",
            "Idle timeout must be a whole number",
            Some((|n| n >= 0.0, "Idle timeout cannot be negative")),
        ),
    ];
    for (key, whole, sign) in limits {
        if let Some(number) = value(key) {
            check_number(&mut c, &mut out, &raw_object, key, &number, whole, sign);
        }
    }
    for key in ["workspaceSymbols", "builtIn"] {
        if let Some(flag) = value(key) {
            let before = c.errors.len();
            c.boolean(key, &flag);
            if c.errors.len() == before {
                out.set(key, raw(&flag));
            }
        }
    }

    if c.errors.is_empty() {
        DefinitionValidation::Ok(out)
    } else {
        DefinitionValidation::Invalid(c.errors)
    }
}

fn check_number(
    c: &mut Checker,
    out: &mut OrderedObject,
    raw_object: &OrderedObject,
    key: &str,
    number: &Value,
    whole: &str,
    sign: Option<SignCheck<'_>>,
) {
    let before = c.errors.len();
    c.integer(key, number, whole, sign);
    if c.errors.len() == before {
        if let Some(text) = raw_object.get(key) {
            out.set(key, text.to_owned());
        }
    }
}

/// Validate a list of definitions given as JSON text. Errors are addressed
/// by entry index; a repeated id is reported against the later entry so the
/// first definition of an id stays usable.
pub fn validate_definitions(text: &str) -> DefinitionsValidation {
    let Ok(entries) = serde_json::from_str::<Vec<Box<RawValue>>>(text) else {
        return DefinitionsValidation {
            definitions: Vec::new(),
            errors: vec![DefinitionError {
                field: String::new(),
                message: "Definitions must be a JSON array".to_owned(),
            }],
        };
    };
    let mut result = DefinitionsValidation::default();
    let mut seen: Vec<String> = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        match validate_definition(entry.get()) {
            DefinitionValidation::Invalid(errors) => {
                for error in errors {
                    let field = if error.field.is_empty() {
                        index.to_string()
                    } else {
                        format!("{index}.{}", error.field)
                    };
                    result.errors.push(DefinitionError { field, message: error.message });
                }
            }
            DefinitionValidation::Ok(definition) => {
                let id: String = definition.parse("id").unwrap_or_default();
                if seen.contains(&id) {
                    result.errors.push(DefinitionError {
                        field: format!("{index}.id"),
                        message: format!("Duplicate definition id \"{id}\""),
                    });
                    continue;
                }
                seen.push(id);
                result.definitions.push(definition);
            }
        }
    }
    result
}

#[derive(Serialize)]
#[serde(untagged)]
enum ValidationJson<'a> {
    Ok { ok: bool, definition: &'a OrderedObject },
    Invalid { ok: bool, errors: &'a [DefinitionError] },
}

/// [`validate_definition`] as `{"ok":true,"definition":…}` or
/// `{"ok":false,"errors":[…]}` JSON text.
pub fn validate_definition_json(text: &str) -> String {
    let result = validate_definition(text);
    let json = match &result {
        DefinitionValidation::Ok(definition) => ValidationJson::Ok { ok: true, definition },
        DefinitionValidation::Invalid(errors) => ValidationJson::Invalid { ok: false, errors },
    };
    serde_json::to_string(&json).expect("validation serializes")
}

/// [`validate_definitions`] as `{"definitions":[…],"errors":[…]}` JSON text.
pub fn validate_definitions_json(text: &str) -> String {
    #[derive(Serialize)]
    struct ListJson<'a> {
        definitions: &'a [OrderedObject],
        errors: &'a [DefinitionError],
    }
    let result = validate_definitions(text);
    serde_json::to_string(&ListJson { definitions: &result.definitions, errors: &result.errors })
        .expect("validation serializes")
}
