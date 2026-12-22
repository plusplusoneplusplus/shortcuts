//! The workspace language-server configuration's rules (was the pure part of
//! coc's `server/language-servers/repository.ts`): what a parsed
//! `language-servers.json` yields with its warnings, what a write accepts,
//! and the `disabled` list. Reading, `JSON.parse` (its error texts are V8's),
//! the atomic write and the change listeners stay with the caller.

use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::Value;

use super::ordered::OrderedObject;
use super::schema::{validate_definitions, DefinitionError};
use super::search_paths::validate_search_paths;

/// `{ definitions, searchPaths?, disabled? }`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageServerConfig {
    pub definitions: Vec<OrderedObject>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub search_paths: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disabled: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigWarning {
    pub file_path: String,
    pub kind: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConfigRead {
    pub value: LanguageServerConfig,
    pub status: &'static str,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum ConfigWrite {
    Ok { ok: bool, config: LanguageServerConfig },
    Invalid { ok: bool, errors: Vec<DefinitionError> },
}

/// Ids a workspace turned off: each must look like a definition id; repeats
/// are dropped; unknown ids are kept.
pub fn validate_disabled_ids(raw: &Value) -> (Vec<String>, Vec<DefinitionError>) {
    let Some(entries) = raw.as_array() else {
        return (
            Vec::new(),
            vec![DefinitionError {
                field: String::new(),
                message: "Disabled servers must be a list of ids".to_owned(),
            }],
        );
    };
    let mut disabled: Vec<String> = Vec::new();
    let mut errors = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        match entry.as_str().filter(|id| is_definition_id(id)) {
            Some(id) => {
                if !disabled.iter().any(|seen| seen == id) {
                    disabled.push(id.to_owned());
                }
            }
            None => errors.push(DefinitionError {
                field: index.to_string(),
                message: "Must be a language server id".to_owned(),
            }),
        }
    }
    (disabled, errors)
}

/// `/^[a-z0-9][a-z0-9._-]*$/`.
fn is_definition_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

fn suffixed(prefix: &str, field: &str) -> String {
    if field.is_empty() {
        prefix.to_owned()
    } else {
        format!("{prefix}.{field}")
    }
}

/// What a parsed `language-servers.json` yields: invalid definitions, search
/// paths and ids are dropped with a warning each; a value that is not an
/// object yields the empty configuration and one warning.
pub fn normalize_config(parsed: &str, file_path: &str, win32: bool) -> ConfigRead {
    let warning = |kind: &'static str, message: String| ConfigWarning {
        file_path: file_path.to_owned(),
        kind,
        message,
    };
    let Ok(object) = serde_json::from_str::<OrderedObject>(parsed) else {
        return ConfigRead {
            value: LanguageServerConfig {
                definitions: Vec::new(),
                search_paths: Vec::new(),
                disabled: Vec::new(),
            },
            status: "invalid",
            warnings: vec![warning(
                "invalid-shape",
                "Language server config must contain a JSON object".to_owned(),
            )],
        };
    };
    let mut warnings = Vec::new();
    let mut definitions = Vec::new();
    if let Some(raw) = object.get("definitions") {
        let result = validate_definitions(raw.get());
        definitions = result.definitions;
        for error in result.errors {
            let message = if error.field.is_empty() {
                error.message
            } else {
                format!("{}: {}", error.field, error.message)
            };
            warnings.push(warning("invalid-definition", message));
        }
    }
    let mut search_paths = Vec::new();
    if let Some(raw) = object.get("searchPaths") {
        let result = validate_search_paths(&value_of(raw), win32);
        search_paths = result.search_paths;
        for error in result.errors {
            warnings.push(warning(
                "invalid-search-path",
                format!("{}: {}", suffixed("searchPaths", &error.field), error.message),
            ));
        }
    }
    let mut disabled = Vec::new();
    if let Some(raw) = object.get("disabled") {
        let (ids, errors) = validate_disabled_ids(&value_of(raw));
        disabled = ids;
        for error in errors {
            warnings.push(warning(
                "invalid-disabled",
                format!("{}: {}", suffixed("disabled", &error.field), error.message),
            ));
        }
    }
    ConfigRead {
        value: LanguageServerConfig { definitions, search_paths, disabled },
        status: "ok",
        warnings,
    }
}

/// What a write keeps, or every field error (addressed from the config's
/// root) when anything is invalid, so the last valid file stays.
pub fn validate_config_write(
    definitions: &RawValue,
    search_paths: &RawValue,
    disabled: &RawValue,
    win32: bool,
) -> ConfigWrite {
    let definitions = validate_definitions(definitions.get());
    let search_paths = validate_search_paths(&value_of(search_paths), win32);
    let (disabled, disabled_errors) = validate_disabled_ids(&value_of(disabled));
    let mut errors: Vec<DefinitionError> = definitions
        .errors
        .into_iter()
        .map(|e| DefinitionError { field: format!("definitions.{}", e.field), message: e.message })
        .collect();
    errors.extend(
        search_paths.errors.into_iter().map(|e| DefinitionError {
            field: suffixed("searchPaths", &e.field),
            message: e.message,
        }),
    );
    errors.extend(
        disabled_errors
            .into_iter()
            .map(|e| DefinitionError { field: suffixed("disabled", &e.field), message: e.message }),
    );
    if !errors.is_empty() {
        return ConfigWrite::Invalid { ok: false, errors };
    }
    ConfigWrite::Ok {
        ok: true,
        config: LanguageServerConfig {
            definitions: definitions.definitions,
            search_paths: search_paths.search_paths,
            disabled,
        },
    }
}

fn value_of(raw: &RawValue) -> Value {
    serde_json::from_str(raw.get()).unwrap_or(Value::Null)
}
