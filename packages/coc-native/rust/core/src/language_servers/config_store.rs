//! The workspace language-server configuration on disk
//! (`<dataDir>/repos/<workspaceId>/language-servers.json`): reading it with
//! its warnings, writing it atomically, the definitions a workspace may
//! start, and the settings response built from them (was coc's
//! `server/language-servers/repository.ts` and the response half of
//! `config-ops.ts`). The rules themselves are in [`super::config`].

use std::path::Path;

use serde_json::value::{to_raw_value, RawValue};

use super::config::{
    normalize_config, validate_config_write, ConfigRead, ConfigWarning, ConfigWrite,
    LanguageServerConfig,
};
use super::ordered::OrderedObject;
use super::presets::{installable_for_effective, merge_with_built_ins};
use super::runtimes::{installable_definition_ids, RuntimeContext, RuntimeHost};
use crate::ado::request::pretty_json;
use crate::forge_skills::node_path;
use crate::storage_snapshot::fs::{atomic_write_text, lock_file};
use crate::transcripts::json::Json;

/// Name of the configuration file within a repo's data directory.
pub const LANGUAGE_SERVERS_FILE_NAME: &str = "language-servers.json";

pub fn config_path(data_dir: &str, workspace_id: &str) -> String {
    node_path::join(&[data_dir, "repos", workspace_id, LANGUAGE_SERVERS_FILE_NAME])
}

fn empty_config() -> LanguageServerConfig {
    LanguageServerConfig { definitions: Vec::new(), search_paths: Vec::new(), disabled: Vec::new() }
}

/// A missing file is not a warning: language support was never configured. A
/// corrupt file yields the built-in defaults plus a warning, and an invalid
/// definition is dropped with one while the valid ones survive.
pub fn read_config(data_dir: &str, workspace_id: &str) -> ConfigRead {
    let file_path = config_path(data_dir, workspace_id);
    if !Path::new(&file_path).exists() {
        return ConfigRead { value: empty_config(), status: "missing", warnings: Vec::new() };
    }
    let invalid = |message: String| ConfigRead {
        value: empty_config(),
        status: "invalid",
        warnings: vec![ConfigWarning {
            file_path: file_path.clone(),
            kind: "invalid-json",
            message,
        }],
    };
    let text = match std::fs::read(&file_path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) => return invalid(error.to_string()),
    };
    match serde_json::from_str::<Json>(&text) {
        Ok(parsed) => normalize_config(&parsed.stringify(), &file_path, cfg!(windows)),
        Err(error) => invalid(error.to_string()),
    }
}

/// The parts of a configuration to write, each as its JSON text.
#[derive(Clone, Copy, Default)]
pub struct ConfigParts<'a> {
    pub definitions: Option<&'a RawValue>,
    pub search_paths: Option<&'a RawValue>,
    pub disabled: Option<&'a RawValue>,
}

/// Validates and persists a configuration. An omitted part keeps what is
/// stored with `keep_omitted`, and is emptied without. Any field-level error
/// aborts the whole write, so the last valid configuration stays on disk.
///
/// Node and coc-server both write this file, so the read and the write happen
/// under one file lock.
pub fn write_config(
    data_dir: &str,
    workspace_id: &str,
    parts: ConfigParts<'_>,
    keep_omitted: bool,
) -> Result<ConfigWrite, String> {
    let path = config_path(data_dir, workspace_id);
    let _writing = lock_file(&format!("{path}.lock"))?;
    let stored =
        if keep_omitted { read_config(data_dir, workspace_id).value } else { empty_config() };
    let raw = |json: serde_json::Result<Box<RawValue>>| json.map_err(|e| e.to_string());
    let definitions = raw(to_raw_value(&stored.definitions))?;
    let search_paths = raw(to_raw_value(&stored.search_paths))?;
    let disabled = raw(to_raw_value(&stored.disabled))?;
    let result = validate_config_write(
        parts.definitions.unwrap_or(&definitions),
        parts.search_paths.unwrap_or(&search_paths),
        parts.disabled.unwrap_or(&disabled),
        cfg!(windows),
    );
    if let ConfigWrite::Ok { config, .. } = &result {
        let text = serde_json::to_string(config).map_err(|e| e.to_string())?;
        let json = Json::parse(&text).ok_or("the configuration did not serialize")?;
        atomic_write_text(&path, &pretty_json(&json))?;
    }
    Ok(result)
}

/// The definitions a workspace may start: presets layered with its own, minus
/// the ones it turned off.
pub fn startable_definitions(config: &LanguageServerConfig) -> Vec<OrderedObject> {
    merge_with_built_ins(&config.definitions)
        .into_iter()
        .filter(|definition| {
            definition.parse::<String>("id").is_none_or(|id| !config.disabled.contains(&id))
        })
        .collect()
}

/// What settings render for a workspace: the stored configuration, the
/// effective and startable definitions, what CoC can install, and the live
/// sessions (`runtimes`, rows of the host's `states`). Host paths stay out.
pub fn config_response(
    data_dir: &str,
    workspace_id: &str,
    runtimes: &Json,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> String {
    let read = read_config(data_dir, workspace_id);
    let effective = merge_with_built_ins(&read.value.definitions);
    let commands: Vec<(String, Option<String>)> = effective
        .iter()
        .filter_map(|d| Some((d.parse::<String>("id")?, d.parse::<String>("command"))))
        .collect();
    let installable = installable_definition_ids(ctx, host).unwrap_or_default();
    let list = |definitions: &[OrderedObject]| {
        serde_json::to_string(definitions)
            .ok()
            .and_then(|text| Json::parse(&text))
            .unwrap_or(Json::Arr(Vec::new()))
    };
    let strings = |items: &[String]| Json::Arr(items.iter().cloned().map(Json::Str).collect());
    obj([
        ("definitions", list(&read.value.definitions)),
        ("effective", list(&effective)),
        ("startable", list(&startable_definitions(&read.value))),
        ("searchPaths", strings(&read.value.search_paths)),
        ("disabled", strings(&read.value.disabled)),
        ("installable", strings(&installable_for_effective(&installable, &commands))),
        ("status", Json::Str(read.status.to_owned())),
        (
            "warnings",
            Json::Arr(
                read.warnings
                    .into_iter()
                    .map(|warning| {
                        obj([
                            ("kind", Json::Str(warning.kind.to_owned())),
                            ("message", Json::Str(warning.message)),
                        ])
                    })
                    .collect(),
            ),
        ),
        (
            "runtimes",
            Json::Arr(runtimes.as_array().unwrap_or(&[]).iter().map(runtime_row).collect()),
        ),
    ])
    .stringify()
}

/// The parts of a session's state settings show.
fn runtime_row(state: &Json) -> Json {
    const FIELDS: [&str; 9] = [
        "sessionId",
        "definitionId",
        "displayName",
        "projectRoot",
        "status",
        "detail",
        "runtime",
        "recoveryCommand",
        "lastAttemptAt",
    ];
    Json::Obj(
        FIELDS
            .iter()
            .filter_map(|key| Some(((*key).to_owned(), state.get(key)?.clone())))
            .collect(),
    )
}

/// An object literal.
pub(crate) fn obj<const N: usize>(entries: [(&str, Json); N]) -> Json {
    Json::Obj(entries.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(text: &str) -> Box<RawValue> {
        RawValue::from_string(text.to_owned()).unwrap()
    }

    fn write(dir: &str, definitions: &str, search: &str, disabled: &str) -> ConfigWrite {
        let (definitions, search_paths, disabled) = (raw(definitions), raw(search), raw(disabled));
        let parts = ConfigParts {
            definitions: Some(&definitions),
            search_paths: Some(&search_paths),
            disabled: Some(&disabled),
        };
        write_config(dir, "ws", parts, false).unwrap()
    }

    const ECHO: &str = r#"{"id":"echo","displayName":"Echo","languageIds":["plaintext"],"filePatterns":["**/*.txt"],"command":"node","args":[],"rootMarkers":[],"settings":{"z":1,"a":[]}}"#;

    #[test]
    fn a_missing_file_is_the_default_and_a_corrupt_one_warns() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let read = read_config(&data, "ws");
        assert_eq!((read.status, read.warnings.len()), ("missing", 0));

        let path = config_path(&data, "ws");
        std::fs::create_dir_all(Path::new(&path).parent().unwrap()).unwrap();
        std::fs::write(&path, "{nope").unwrap();
        let read = read_config(&data, "ws");
        assert_eq!((read.status, read.warnings[0].kind), ("invalid", "invalid-json"));
        assert!(read.value.definitions.is_empty());
        assert!(!startable_definitions(&read.value).is_empty(), "presets still start");
    }

    #[test]
    fn a_write_round_trips_and_an_invalid_one_keeps_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().to_string_lossy().into_owned();
        let written = write(&data, &format!("[{ECHO}]"), "[]", r#"["rust"]"#);
        assert!(matches!(written, ConfigWrite::Ok { .. }));
        let text = std::fs::read_to_string(config_path(&data, "ws")).unwrap();
        assert!(
            text.starts_with("{\n  \"definitions\": [\n    {\n      \"id\": \"echo\""),
            "{text}"
        );
        assert!(text.contains("\"settings\": {\n        \"z\": 1,\n        \"a\": []\n      }"));
        assert!(!text.contains("searchPaths"));

        let refused = write(&data, r#"[{"id":"BAD ID"}]"#, "[]", "[]");
        let ConfigWrite::Invalid { errors, .. } = refused else { panic!("accepted") };
        assert!(errors.iter().all(|e| e.field.starts_with("definitions.0")), "{errors:?}");
        assert_eq!(std::fs::read_to_string(config_path(&data, "ws")).unwrap(), text);

        let ids: Vec<String> = startable_definitions(&read_config(&data, "ws").value)
            .iter()
            .filter_map(|d| d.parse("id"))
            .collect();
        assert!(ids.contains(&"echo".to_owned()) && !ids.contains(&"rust".to_owned()));
    }

    #[test]
    fn changes_to_different_parts_at_once_are_all_kept() {
        let dir = tempfile::tempdir().unwrap();
        let data = &*dir.path().to_string_lossy();
        let (paths, off) = (raw(r#"["~/bin"]"#), raw(r#"["rust"]"#));
        let searches = ConfigParts { search_paths: Some(&paths), ..Default::default() };
        let turns_off = ConfigParts { disabled: Some(&off), ..Default::default() };
        for _ in 0..20 {
            write(data, &format!("[{ECHO}]"), "[]", "[]");
            std::thread::scope(|scope| {
                for parts in [searches, turns_off] {
                    scope.spawn(move || write_config(data, "ws", parts, true).unwrap());
                }
            });
            let stored = read_config(data, "ws").value;
            assert_eq!(stored.definitions.len(), 1);
            assert_eq!((stored.search_paths.len(), stored.disabled.len()), (1, 1));
        }
        write_config(data, "ws", turns_off, false).unwrap();
        assert!(read_config(data, "ws").value.definitions.is_empty(), "a replaced part");
    }
}
